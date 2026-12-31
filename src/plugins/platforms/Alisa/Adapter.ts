import type { IButtonType } from '../../../components/button/Button';
import type { INlu } from '../../../components/nlu/interfaces/INlu';
import type { BotController } from '../../../controller/BotController';
import type { AppContext } from '../../../core/AppContext';
import { Text } from '../../../utils/standard/Text';
import { isPromise } from '../../../utils/isPromise';
import type { TEventType } from '../../../core/events';
import { BasePlatform, EMPTY_QUERY_ERROR } from '../Base/Base';
import {
    initUserCommand,
    hasAnyNluKey,
    tryParse,
    verifyPlainSecret,
    isNonEmptyStateObject,
} from '../Base/utils';
import { isOptionalUserId } from '../Base/userId';
import { stateWithinLimit } from '../Base/stateSize';
import { buttonProcessing } from './Button';
import { cardProcessing } from './Card';
import { soundProcessing } from './Sound';
import type {
    IAlisaBigImage,
    IAlisaButton,
    IAlisaItemsList,
    IAlisaRequest,
    IAlisaRequestMeta,
    IAlisaRequestState,
    IAlisaResponse,
    IAlisaSession,
    IAlisaWebhookRequest,
    IAlisaWebhookResponse,
} from './interfaces/IAlisaPlatform';
import { T_ALISA, VERSION, ALISA_STATE_MAX_BYTES } from './constants';

const ALISA_TTS_MAX_LENGTH = 1024;
// `[^<>]*` вместо `[^>]*` — иначе `<speaker<speaker…` без `>` даёт O(n²) (см. Base/utils.ts).
const ALISA_TTS_TAG_REGEXP = /<speaker\b[^<>]*>|sil\s*<\[\d+\]>/gi;

/**
 * Допустимый объект состояния (не массив и не null) для fallback при пустых `{}`.
 * @param value Значение из state
 * @returns true для объекта состояния
 */
function isStateObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Обрезает произносимый текст Алисы, не считая служебные звуковые теги.
 * @param tts Строка TTS (при null возвращается пустая строка)
 * @returns Строка TTS не длиннее 1024 видимых символов; теги `<speaker>` и `sil <[...]>` не учитываются
 */
function resizeAlisaTts(tts: string | null): string {
    if (!tts) {
        return '';
    }
    let result = '';
    let visibleLength = 0;
    let cursor = 0;
    ALISA_TTS_TAG_REGEXP.lastIndex = 0;
    for (
        let match = ALISA_TTS_TAG_REGEXP.exec(tts);
        match;
        match = ALISA_TTS_TAG_REGEXP.exec(tts)
    ) {
        const plain = tts.slice(cursor, match.index);
        const remaining = ALISA_TTS_MAX_LENGTH - visibleLength;
        if (plain.length > remaining) {
            return result + Text.resize(plain, remaining, false);
        }
        result += plain + match[0];
        visibleLength += plain.length;
        cursor = match.index + match[0].length;
    }
    return result + Text.resize(tts.slice(cursor), ALISA_TTS_MAX_LENGTH - visibleLength, false);
}

interface IState {
    user_state_update: object;
    application_state: object;
    session_state: object;
}

/**
 * Адаптер Яндекс.Диалогов (Алиса): принимает вебхук, заполняет `BotController`
 * и формирует ответ платформы.
 *
 * Поддерживает голос и текст, состояние user/application/session, карточки,
 * кнопки, TTS-эффекты и health-check (`ping` → `pong`).
 *
 * Настройка:
 * - токен (`ALISA_TOKEN` или конструктор) нужен для загрузки изображений и звуков;
 * - вебхук: `bot.start()` и публичный HTTPS-URL в консоли Яндекс.Диалогов;
 * - `alisa_skill_id` — ожидаемый `session.skill_id`: запросы с другим значением
 *   отклоняются. Это не подпись: payload контролирует отправитель.
 *
 * Для загрузки медиа вне запроса используйте `Preload` с опцией `alisaSkillId`.
 * @example
 * ```ts
 * // Простейший навык для Алисы, который отвечает на приветствие
 * import { Bot } from 'umbot';
 * import { AlisaAdapter } from 'umbot/plugins';
 *
 * const bot = new Bot()
 *     .use(new AlisaAdapter('YOUR_OAUTH_TOKEN')) // Токен нужен только для загрузки изображений/звуков; альтернатива — env ALISA_TOKEN
 *     .addCommand('start', ['привет'], (_text, ctx) => {
 *         ctx.text = 'Привет! Я твой первый навык для Алисы';
 *     });
 *
 * bot.start('0.0.0.0', 3000); // снаружи — HTTPS-URL, указанный в консоли Яндекс.Диалогов
 * ```
 *
 * @see {@link https://yandex.ru/dev/dialogs/alice/doc/protocol-docpage/ | Протокол Яндекс.Диалогов}
 * @see Bot
 * @see BotController
 * @see BasePlatform
 *
 * @group Адаптеры платформ
 */
export class AlisaAdapter extends BasePlatform<string | IAlisaWebhookRequest> {
    /**
     * Идентификатор платформы Яндекс.Алиса.
     */
    platformName = T_ALISA;
    /**
     * Универсальные события Алисы (для валидации addEvent): текст и account_linking.
     */
    supportedEvents: readonly TEventType[] = ['message', 'auth'];
    /**
     * Известные опции адаптера. `alisa_skill_id` — ожидаемый `session.skill_id`
     * вебхука: при заданной опции запросы с другим skill_id отклоняются (см.
     * `isCorrectQuery`). Остальные ключи дают предупреждение (см. BasePlatform).
     */
    protected _knownPlatformOptions: readonly string[] = ['alisa_skill_id'];

    /**
     * Предупреждение о нескольких хранилищах state уже выведено. Алиса при
     * включённом хранении присылает session/application (и user) в каждом
     * запросе — это штатный протокол, поэтому сообщаем о выборе один раз,
     * а не спамим лог на каждом запросе горячего пути.
     */
    #warnedMultipleStates = false;

    /**
     * Инициализирует адаптер: вызывает базовую инициализацию и пробрасывает
     * переданный в конструкторе токен в конфигурацию платформы.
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
    }

    /**
     * Проверяет, что входящий webhook-запрос принадлежит Алисе.
     * Отличает Алису от Маруси по `meta.client_id` и виду `session.application.application_id`.
     * @param query Входящий webhook-запрос
     * @param _headers Заголовки HTTP-запроса (не используются: у Алисы нет подписи webhook)
     * @returns `true`, если запрос относится к платформе Алиса
     */
    isPlatformOnQuery(query: IAlisaWebhookRequest, _headers?: Record<string, unknown>): boolean {
        if (!query) {
            this.appContext?.logWarn(`AlisaAdapter.isPlatformOnQuery(): ${EMPTY_QUERY_ERROR}`);
            return false;
        }
        // Событие привязки аккаунта приходит без session/request — тот же
        // признак, по которому его разбирает setQueryData.
        if (query.account_linking_complete_event && !query.session && !query.request) {
            const clientId = query.meta?.client_id;
            return !(typeof clientId === 'string' && clientId.includes('MailRu'));
        }
        if (query.request && query.version && query.session) {
            // Поля meta/session приходят от отправителя без подписи: нестроковое
            // значение не повод падать с TypeError (та же защита — в MarusiaAdapter).
            const clientId = query.meta?.client_id;
            if (typeof clientId === 'string') {
                if (clientId.includes('yandex.searchplugin')) {
                    return true;
                }
                if (clientId.includes('MailRu')) {
                    return false;
                }
            }
            const applicationId = query.session.application?.application_id;
            if (typeof applicationId === 'string' && applicationId) {
                return applicationId !== applicationId.toLowerCase();
            }
            this.appContext?.logWarn(
                'AlisaAdapter.isPlatformOnQuery(): Не удалось однозначно определить платформу (Алиса/Маруся). Используется fallback на Алису.',
            );
            return true;
        }
        return false;
    }

    /**
     * Проверяет запрос при заданной опции `alisa_skill_id`: `session.skill_id`
     * должен совпадать с ожидаемым. Отсекает чужой трафик на ваш URL (другой
     * навык, чужой сценарий, опечатка роутинга). Это НЕ подпись: Алиса не
     * подписывает вебхуки, весь payload контролирует отправитель, поэтому
     * от целевой подделки (атакующий знает и адрес, и skill_id) опция не
     * защищает — для этого нужна сетевая изоляция.
     * @param query Входящий webhook-запрос (сырое тело строкой или объект)
     * @param _headers Заголовки HTTP-запроса (не используются)
     * @param parsedQuery Тело, разобранное из JSON фреймворком
     * @returns `true`, если проверка не включена или skill_id совпал
     */
    isCorrectQuery(
        query: string | IAlisaWebhookRequest,
        _headers?: Record<string, unknown>,
        parsedQuery?: unknown,
    ): boolean {
        const expected = this._platformOptions?.alisa_skill_id;
        if (typeof expected !== 'string' || expected === '') {
            return true;
        }
        const body = (parsedQuery ?? tryParse(query)) as IAlisaWebhookRequest;
        if (typeof body !== 'object' || body === null) {
            return false;
        }
        // В событии привязки аккаунта нет session.skill_id — при включённом
        // фильтре навыка проверить событие невозможно, поэтому он отклоняется.
        if (body.account_linking_complete_event && !body.session && !body.request) {
            this.appContext?.logWarn(
                'AlisaAdapter.isCorrectQuery(): событие привязки аккаунта не содержит session.skill_id и отклонено при включённой проверке alisa_skill_id.',
            );
            return false;
        }
        return verifyPlainSecret(expected, body.session?.skill_id);
    }

    /**
     * Инициализирует команду пользователя от Алисы.
     * Обрабатывает различные типы запросов и сохраняет команду в контроллере
     * @param request Объект запроса от пользователя
     * @param controller Контроллер приложения
     */
    #initUserCommand(request: IAlisaRequest, controller: BotController): void {
        initUserCommand(request, controller);
    }

    /**
     * Устанавливает идентификатор пользователя.
     * Определяет ID пользователя из сессии или приложения
     * @param controller Контроллер приложения
     * @param session Сессия запроса Алисы (если задана — ID берётся из неё)
     * @returns false для недопустимого типа идентификатора
     */
    #setUserId(controller: BotController, session?: IAlisaSession): boolean {
        if (!this.appContext || !session) {
            return true;
        }
        const user = this.appContext.platformParams.isAuthUser ? session.user : undefined;
        const authUserId = user?.user_id;
        const applicationId = session.application?.application_id;
        // Отсутствие application_id сохраняет прежний fallback к session.user_id.
        const userId =
            authUserId !== undefined
                ? authUserId
                : applicationId === undefined
                  ? (session.user_id ?? '')
                  : applicationId;
        if (!isOptionalUserId(userId)) {
            controller.platformOptions.error =
                'AlisaAdapter.setQueryData(): недопустимый тип идентификатора пользователя.';
            return false;
        }
        controller.userId = userId;
        controller.platformOptions.isState = authUserId !== undefined;
        // Явный auth, переданный в Bot.run(), приоритетнее токена из payload.
        if (authUserId !== undefined && controller.userToken === null) {
            controller.userToken = user?.access_token || null;
        }
        return true;
    }

    /**
     * Устанавливает состояние приложения.
     * Определяет тип хранилища и сохраняет состояние в контроллере
     * @param controller Контроллер приложения
     * @param state Объект состояния из запроса
     */
    #setState(controller: BotController, state: IAlisaRequestState | null | undefined): void {
        if (!state || typeof state !== 'object') {
            return;
        }
        const { user, application, session } = state;
        const hasUser = isNonEmptyStateObject(user);
        const hasApplication = isNonEmptyStateObject(application);
        const hasSession = isNonEmptyStateObject(session);
        const multipleStates = hasUser
            ? hasApplication || hasSession
            : hasApplication && hasSession;
        if (multipleStates && !this.#warnedMultipleStates) {
            this.#warnedMultipleStates = true;
            this.appContext?.logWarn(
                'AlisaAdapter.setQueryData(): запрос содержит несколько хранилищ state; выбран наиболее приоритетный доступный уровень user → application → session.',
            );
        }
        if (hasUser) {
            controller.state = user;
            controller.platformOptions.stateName = 'user_state_update';
            return;
        }
        if (hasApplication) {
            controller.state = application;
            controller.platformOptions.stateName = 'application_state';
            return;
        }
        if (hasSession) {
            controller.state = session;
            controller.platformOptions.stateName = 'session_state';
            return;
        }
        // Пустые {} приходят в каждом каноническом payload; сохраняем прежний
        // приоритет, чтобы платформа знала выбранный stateName для локального хранения.
        if (isStateObject(user)) {
            controller.state = user;
            controller.platformOptions.stateName = 'user_state_update';
            return;
        }
        if (isStateObject(application)) {
            controller.state = application;
            controller.platformOptions.stateName = 'application_state';
            return;
        }
        if (isStateObject(session)) {
            controller.state = session;
            controller.platformOptions.stateName = 'session_state';
        }
    }

    /**
     * Срок ответа Алисе: после него навык считается не ответившим.
     * @returns `MAX_TIME_REQUEST`, мс
     */
    getResponseTimeout(): number {
        return this.MAX_TIME_REQUEST;
    }

    /**
     * Разбирает запрос Алисы и наполняет контроллер данными: команда, NLU,
     * идентификатор пользователя, состояние, метаданные, health-check ping.
     * @param query Входящий webhook-запрос Алисы
     * @param controller Контроллер приложения
     * @returns `true`, если запрос успешно разобран
     */
    setQueryData(query: IAlisaWebhookRequest, controller: BotController): boolean {
        if (this.appContext) {
            if (query) {
                controller.requestObject = query;
                if (query.account_linking_complete_event && !query.session && !query.request) {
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
                        'AlisaAdapter.setQueryData(): Переданы некорректные данные для авторизации!';
                    return false;
                }

                if (!this.#setUserId(controller, query.session)) {
                    return false;
                }
                this.#initUserCommand(query.request, controller);
                // Пустой nlu не записываем (см. hasAnyNluKey в Base/utils).
                const nlu = query.request.nlu;
                if (nlu && hasAnyNluKey(nlu)) {
                    // IAlisaNlu структурно уже INlu (поля tokens/entities/intents
                    // совместимы), расхождение — только в strict-типизации опций.
                    controller.nlu.setNlu(nlu as INlu);
                }

                controller.userMeta = query.meta || {};
                controller.messageId = query.session.message_id;

                if (query.state !== undefined) {
                    this.#setState(controller, query.state);
                }

                controller.platformOptions.appId = query.session.skill_id;
                controller.isScreen =
                    (controller.userMeta as IAlisaRequestMeta).interfaces?.screen !== undefined;
                /*
                 * Раз в какое-то время Яндекс отправляет запрос ping, для проверки корректности работы навыка.
                 * @see (https://yandex.ru/dev/dialogs/alice/doc/health-check-docpage/) Смотри тут
                 */
                if (!query.request.command && query.request.original_utterance === 'ping') {
                    controller.text = 'pong';
                    controller.platformOptions.sendInInit = {
                        version: VERSION,
                        response: {
                            text: 'pong',
                            // end_session — обязательное поле ответа по протоколу;
                            // без него health-check мог считать навык неотвечающим.
                            end_session: false,
                        },
                    };
                }
                return true;
            } else {
                controller.platformOptions.error = `AlisaAdapter.setQueryData(): ${EMPTY_QUERY_ERROR}`;
            }
        }
        return false;
    }

    /**
     * Формирует ответ для пользователя.
     * Собирает текст, TTS, карточки и кнопки в единый объект ответа
     * @param controller Контроллер приложения
     * @returns {IAlisaResponse | Promise<IAlisaResponse>} Объект ответа для Алисы;
     *   промис — только с карточкой, для которой загружается image_id
     */
    protected _getResponse(controller: BotController): IAlisaResponse | Promise<IAlisaResponse> {
        if (controller.text.length > 1024) {
            this.appContext?.logWarn(
                'AlisaAdapter._getResponse(): текст превышает лимит 1024 символа и будет сокращён.',
            );
        }
        const resizedText = Text.resize(controller.text, 1024);
        // Если строки совпадают и целиком входят в ответ, отдельный разбор TTS не нужен.
        const tts =
            controller.tts === controller.text && controller.text.length <= ALISA_TTS_MAX_LENGTH
                ? resizedText
                : resizeAlisaTts(controller.tts);
        const response: IAlisaResponse = {
            text: resizedText,
            tts: tts,
            end_session: controller.isEnd,
        };
        if (controller.isScreen) {
            if (controller.isCardInit() && controller.card.images.length) {
                // Карточка грузит image_id в Яндекс — ждать нужно только здесь.
                return this.#responseWithCard(controller, response);
            }
            response.buttons = this.#screenButtons(controller);
        }
        this.#warnIfEmpty(response);
        return response;
    }

    /** Кнопки для устройства с экраном; без кнопок адаптер возвращает пустой массив. */
    #screenButtons(controller: BotController): IAlisaButton[] | null {
        if (!controller.isButtonsInit()) {
            return [];
        }
        const fn = (buttons: IButtonType[]): IAlisaButton[] | null => {
            return buttonProcessing(buttons, false, this.appContext) as IAlisaButton[];
        };
        return controller.buttons.getButtons(fn);
    }

    /** Предупреждает, если в ответе пусты и text, и tts. */
    #warnIfEmpty(response: IAlisaResponse): void {
        if (!response.text && !response.tts) {
            this.appContext?.logWarn(
                'AlisaAdapter._getResponse(): text и tts пусты. Ответ сохранён без подстановки; такой вариант находится вне документированного контракта Алисы.',
            );
        }
    }

    /**
     * Дорабатывает ответ после загрузки карточки. cardProcessing асинхронный
     * (загрузка image_id в Яндекс), и сбой слоя БД/API не должен ронять весь
     * ответ в 500. Деградируем: ответ уходит без карточки, ошибка — в лог.
     * @param controller Контроллер приложения
     * @param response Ответ без карточки и кнопок
     * @returns {Promise<IAlisaResponse>} Готовый объект ответа
     */
    async #responseWithCard(
        controller: BotController,
        response: IAlisaResponse,
    ): Promise<IAlisaResponse> {
        try {
            response.card = <IAlisaItemsList | IAlisaBigImage>(
                await controller.card.getCards(cardProcessing, controller)
            );
        } catch (e) {
            this.appContext?.logError(
                `AlisaAdapter.getContent(): ошибка формирования карточки, ответ отправлен без неё. Текст ошибки: "${e instanceof Error ? e.message : String(e)}"`,
                { error: e },
            );
        }
        if (!response.card) {
            // exactOptionalPropertyTypes: отсутствие карточки в ответе —
            // это отсутствие поля, а не undefined-значение.
            delete response.card;
        }
        response.buttons = this.#screenButtons(controller);
        this.#warnIfEmpty(response);
        return response;
    }

    /**
     * Формирует итоговый webhook-ответ Алисы: версию протокола, response,
     * директивы авторизации и выбранное state-хранилище (с проверкой лимита байт).
     * @param controller Контроллер приложения
     * @param stateData Состояние для сохранения (user/application/session)
     * @returns {IAlisaWebhookResponse | Promise<IAlisaWebhookResponse>} Готовый ответ для webhook Алисы;
     *   промис — только когда обрабатывается звук или загружается карточка
     */
    getContent(
        controller: BotController,
        stateData?: Record<string, unknown> | null,
    ): IAlisaWebhookResponse | Promise<IAlisaWebhookResponse> {
        const result: IAlisaWebhookResponse = {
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
        result: IAlisaWebhookResponse,
        stateData?: Record<string, unknown> | null,
    ): Promise<IAlisaWebhookResponse> {
        await sound;
        return this.#completeContent(
            controller,
            result,
            await this._getResponse(controller),
            stateData,
        );
    }

    /** Дополняет готовый response директивами авторизации и состоянием хранилища. */
    #completeContent(
        controller: BotController,
        result: IAlisaWebhookResponse,
        response: IAlisaResponse,
        stateData?: Record<string, unknown> | null,
    ): IAlisaWebhookResponse {
        result.response = response;
        if (controller.isAuth && controller.userToken === null) {
            result.response.directives = { start_account_linking: {} };
        }
        if (stateData && !controller.platformOptions.stateName) {
            this.appContext?.logWarn(
                'AlisaAdapter.getContent(): stateData передан без выбранного state-хранилища и не будет отправлен.',
            );
        } else if (controller.platformOptions.stateName && stateData) {
            // Для session_state отсутствие поля = сброс стейта (документация Яндекса:
            // «Стейт сессии перестанет храниться, если в ответе навыка не вернуть
            // свойство session_state»). Поэтому пустой объект ВСЕГДА отправляем как {}:
            // форма ответа не меняется.
            // Оценка читает поля состояния, как и сериализация, поэтому ошибка чтения
            // (геттер, прокси) обрабатывается здесь же: state не уходит, ответ уходит.
            try {
                if (stateWithinLimit(stateData, ALISA_STATE_MAX_BYTES)) {
                    result[controller.platformOptions.stateName as keyof IState] = stateData;
                } else {
                    // Оценка не доказала, что состояние помещается: проверяется точный размер.
                    const stateJson = JSON.stringify(stateData);
                    const stateBytes = Buffer.byteLength(stateJson, 'utf8');
                    if (stateBytes <= ALISA_STATE_MAX_BYTES) {
                        result[controller.platformOptions.stateName as keyof IState] = stateData;
                    } else {
                        this.appContext?.logError(
                            `AlisaAdapter.getContent(): Размер state "${controller.platformOptions.stateName}" ` +
                                `(${stateBytes} байт) превышает лимит API ` +
                                `(${ALISA_STATE_MAX_BYTES} байт). Поле не будет отправлено.`,
                        );
                    }
                }
            } catch (error) {
                this.appContext?.logError(
                    `AlisaAdapter.getContent(): state "${controller.platformOptions.stateName}" не сериализуется и не будет отправлен.`,
                    { error },
                );
            }
        }
        this._timeLimitLog(controller);
        return result;
    }

    /**
     * Использует кастомную обработку TTS через импортируемую функцию
     * {@link soundProcessing} из `./Sound` для вставки звуковых эффектов
     * в соответствии с требованиями Алисы.
     * @param controller Контроллер приложения
     */
    async soundProcessing(controller: BotController): Promise<void> {
        if (controller.isSoundInit()) {
            // eslint-disable-next-line require-atomic-updates
            controller.tts = await controller.sound.getSounds(
                controller.tts,
                soundProcessing,
                controller,
            );
        }
    }

    /**
     * Возвращает состояние из `request.state` (user/application/session).
     * Тип состояния определяется настройками навыка в Яндекс.Диалогах.
     * @param controller Контроллер приложения
     */
    getLocalStorage<TStorageResult = unknown>(controller: BotController): TStorageResult {
        return controller.state as TStorageResult;
    }

    /**
     * Проверяет, присутствует ли сохранённое состояние в запросе.
     *
     * @param controller - контроллер с бизнес-логикой приложения
     * @returns `true`, если состояние есть (не null)
     */
    isLocalStorage(controller: BotController): boolean {
        return controller.state !== null;
    }

    /**
     * Алиса не поддерживает push-сообщения, поэтому всегда возвращает `false`.
     */
    send(): boolean {
        return false;
    }

    /**
     * Формирует пример webhook-запроса Алисы для локального тестирования (BotTest).
     * @param query Текст команды пользователя
     * @param userId Идентификатор пользователя
     * @param count Номер сообщения в сессии (0 — новая сессия)
     * @param state Состояние (session/user/application) для подстановки в запрос
     * @returns Заготовка запроса в формате webhook Алисы
     */
    getQueryExample(
        query: string,
        userId: string,
        count: number,
        state: IAlisaRequestState | string,
    ): Record<string, unknown> {
        return {
            meta: {
                locale: 'ru-RU',
                timezone: 'UTC',
                client_id: 'yandex.searchplugin_local',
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
