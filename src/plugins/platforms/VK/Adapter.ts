import { Request } from '../../../api/request/Request';
import type { BotController } from '../../../controller/BotController';
import type { AppContext } from '../../../core/AppContext';
import { lazyModule } from '../../../utils/lazyModule';
import { Text } from '../../../utils/standard/Text';
import { httpBuildQuery } from '../../../utils/standard/util';
import type { IControllerApi } from '../../../controller';
import type { TEventType } from '../../../core/events';
import type { IMessageRef } from '../../../core/interfaces/IBot';
import { VkRequest, VK_MESSAGE_MAX_LENGTH } from '../API/VkRequest';
import type { IVkParams } from '../API/interfaces/IVkApi';
import { BasePlatform, EMPTY_QUERY_ERROR } from '../Base/Base';
import { buttonProcessing } from './Button';
import { cardProcessing } from './Card';
import { soundProcessing } from './Sound';
import { T_VK } from './constants';
import type { IVkRequestContent, IVkCard } from './interfaces/IVkPlatform';
import type { IAttachment } from '../../../core/interfaces/IAttachment';
import {
    getChatText,
    getPlatformRequestData,
    normalizeActionPayload,
    setThisUserToNlu,
    tryParse,
    shouldProcessChatSound,
    verifyPlainSecret,
} from '../Base/utils';
import { queryExampleUserId } from '../Base/queryExampleUserId';
import { escapeLogText } from '../../../core/utils/logText';

const loadApiFacade = lazyModule(() => require('./apiFacade') as typeof import('./apiFacade'));
const loadAttachments = lazyModule(
    () => require('./attachments') as typeof import('./attachments'),
);
const loadPolling = lazyModule(
    () => require('../Base/polling') as typeof import('../Base/polling'),
);

/** Адрес методов VK API. */
const VK_API_URL = 'https://api.vk.ru/method/';

/** Версия VK API для запросов long polling, если в конфигурации не задана своя. */
const VK_POLLING_API_VERSION = '5.199';

/** Сколько секунд сервер Bots Long Poll держит запрос, если событий нет. */
const VK_POLLING_WAIT = 25;

/** Сервер Bots Long Poll: адрес, ключ сессии и номер последнего события. */
interface IVkLongPollServer {
    server: string;
    key: string;
    ts: string;
}

/** Результат вызова метода VK API для long polling. */
type TVkPollingApiResult = { response: unknown } | { apiError: string };

/**
 * Приводит ID VK к целому числу.
 * @param value ID из ссылки или адреса
 * @returns Целое число или null, если значение не числовое
 */
function toVkInteger(value: string | number): number | null {
    const parsed = typeof value === 'number' ? value : Number(value);
    return Number.isInteger(parsed) && parsed !== 0 ? parsed : null;
}

/**
 * Приводит положительный ID сообщения VK к целому числу.
 * @param value ID сообщения
 * @returns Положительное целое число или null
 */
function toPositiveVkInteger(value: string | number): number | null {
    const parsed = toVkInteger(value);
    return parsed !== null && parsed > 0 ? parsed : null;
}

type IVkRequestData = Record<string, unknown> & {
    eventId?: string;
    peerId?: number;
    /** Событие уже подтверждено через controller.api.answerCallback(). */
    callbackAnswered?: boolean;
};

/**
 * Данные пользователя VK, которые кладутся в NLU.
 */
interface IVkUserInfo {
    first_name: string | null;
    last_name: string | null;
}

/**
 * Время жизни записи в кэше имён пользователей VK (1 час).
 */
const VK_USER_CACHE_TTL = 3_600_000;
/**
 * Максимальное число записей в кэше имён, чтобы он не рос бесконечно.
 */
const VK_USER_CACHE_MAX_SIZE = 5000;

/**
 * Кэш ответов `users.get`.
 *
 * Без кэша `users.get` уходил бы на каждое входящее сообщение: второй сетевой вызов
 * к VK на каждый ответ бота, лишняя задержка и расход лимита 30 запросов в секунду.
 * Имя пользователя меняется редко, поэтому держим его в памяти процесса.
 */
const vkUserCache = new Map<string, { value: IVkUserInfo | null; expiresAt: number }>();

/**
 * Данные пользователя VK из кэша без обращения к API.
 *
 * @param userId Идентификатор пользователя VK
 * @returns Имя и фамилия (`null` — VK не вернул данных); `undefined` — в кэше нет свежей записи
 */
function peekVkUserInfo(userId: string | number): IVkUserInfo | null | undefined {
    const cached = vkUserCache.get(String(userId));
    return cached && cached.expiresAt > Date.now() ? cached.value : undefined;
}

/**
 * Кладёт данные пользователя в кэш имён, вытесняя самую старую запись при переполнении.
 * @param key Идентификатор пользователя строкой
 * @param value Имя и фамилия (`null` — VK не вернул данных)
 * @param now Текущее время, мс
 */
function rememberVkUserInfo(key: string, value: IVkUserInfo | null, now: number): void {
    if (vkUserCache.size >= VK_USER_CACHE_MAX_SIZE) {
        // Map хранит порядок вставки — вытесняем самую старую запись.
        const oldestKey = vkUserCache.keys().next().value;
        if (oldestKey !== undefined) {
            vkUserCache.delete(oldestKey);
        }
    }
    vkUserCache.set(key, { value, expiresAt: now + VK_USER_CACHE_TTL });
}

/**
 * Загружает в кэш имена авторов сообщений пачки long polling одним запросом `users.get`.
 * С прогретым кэшем разбор каждого сообщения синхронный, поэтому сообщения одного
 * пользователя встают в его очередь в порядке пачки, а не в порядке ответов `users.get`.
 * Сбой запроса не кэшируется: имя загрузится при разборе сообщения.
 * @param appContext Контекст приложения
 * @param updates События пачки
 */
async function prefetchVkUsers(appContext: AppContext, updates: unknown[]): Promise<void> {
    const ids = new Set<string>();
    for (const update of updates) {
        const event = update as IVkRequestContent | null;
        const fromId = event?.type === 'message_new' ? event.object?.message?.from_id : undefined;
        if (typeof fromId === 'number' && fromId > 0 && peekVkUserInfo(fromId) === undefined) {
            ids.add(String(fromId));
        }
    }
    if (ids.size === 0) {
        return;
    }
    const now = Date.now();
    const users = await new VkRequest(appContext).usersGet([...ids]);
    if (users === null) {
        return;
    }
    for (const user of users) {
        const key = String(user.id);
        if (ids.delete(key)) {
            rememberVkUserInfo(
                key,
                { first_name: user.first_name || null, last_name: user.last_name || null },
                now,
            );
        }
    }
    // Пользователи, которых VK не вернул, запоминаются как «без имени», как в getVkUserInfo.
    for (const key of ids) {
        rememberVkUserInfo(key, null, now);
    }
}

/**
 * Возвращает данные пользователя VK из кэша либо запрашивает их у API.
 *
 * @param appContext Контекст приложения
 * @param userId Идентификатор пользователя VK
 * @returns Имя и фамилия пользователя либо `null`, если получить их не удалось
 */
async function getVkUserInfo(
    appContext: AppContext,
    userId: string | number,
): Promise<IVkUserInfo | null> {
    const cached = peekVkUserInfo(userId);
    if (cached !== undefined) {
        return cached;
    }
    const key = String(userId);
    const now = Date.now();
    const users = await new VkRequest(appContext).usersGet(userId as number);
    if (users === null) {
        // Сбой сети или ошибка API не кэшируем: иначе транзитивная ошибка VK
        // на час оставляла бы пользователя без имени (null кэшировался вместе
        // с успешным ответом). Повторный запрос попробует получить данные снова.
        return null;
    }
    // users.get возвращает массив — берём первого пользователя.
    const user = users[0];
    const value: IVkUserInfo | null = user
        ? {
              first_name: user.first_name || null,
              last_name: user.last_name || null,
          }
        : null;
    rememberVkUserInfo(key, value, now);
    return value;
}

/**
 * Очищает кэш имён пользователей VK.
 * Нужен для тестов и для сценариев, где данные пользователя должны перечитаться сразу.
 */
export function clearVkUserCache(): void {
    vkUserCache.clear();
}

/**
 * Имя действия «именной» кнопки клавиатуры VK из payload сообщения.
 * @param payload Разобранный payload сообщения
 * @returns Имя действия (как у addAction) либо пустая строка
 */
function getKeyboardActionName(payload: unknown): string {
    if (typeof payload === 'string') {
        const actionName = normalizeActionPayload(payload);
        return actionName === 'start' ? '' : actionName;
    }
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
        return '';
    }
    const source = payload as Record<string, unknown>;
    const name = source.command ?? source.action;
    if (typeof name !== 'string') {
        return '';
    }
    const actionName = normalizeActionPayload(name);
    return actionName === 'start' && source.command === 'start' ? '' : actionName;
}

/**
 * Адаптер VK: принимает Callback API или Bots Long Poll, заполняет
 * `BotController` и отправляет ответ через VK API.
 *
 * Настройка:
 * - нужен токен сообщества с правами на сообщения (`VK_TOKEN`);
 * - включите Callback API в настройках сообщества; `vk_confirmation_token` —
 *   строка подтверждения из того же раздела;
 * - `vk_secret_key` — секрет Callback API: VK присылает его в поле `secret`,
 *   адаптер сверяет значение и отклоняет чужие запросы;
 * - локально без HTTPS: `bot.startPolling()` (Bots Long Poll).
 *
 * Опции конструктора: `vk_api_version`, `vk_confirmation_token`,
 * `vk_load_user_info`, `vk_secret_key`.
 *
 * Поддерживает текст, `message_event`/callback-кнопки, клавиатуры, карусели и голос.
 *
 * @see https://dev.vk.com/ru/api/bots/getting-started
 * @example
 * ```ts
 * // Простейший бот для VK, который отвечает на приветствие
 * import { Bot } from 'umbot';
 * import { VkAdapter } from 'umbot/plugins';
 *
 * const bot = new Bot()
 *     .use(new VkAdapter('YOUR_VK_TOKEN', { vk_confirmation_token: 'YOUR_CONFIRMATION_TOKEN' }))
 *     .addCommand('start', ['привет'], (_text, ctx) => {
 *         ctx.text = 'Привет! Я твой первый бот для ВК';
 *     });
 *
 * bot.start('0.0.0.0', 3000); // снаружи — HTTPS-URL Callback API
 * ```
 *
 * @see Bot
 * @see BotController
 * @see BasePlatform
 *
 * @group Адаптеры платформ
 */
export class VkAdapter extends BasePlatform<string | IVkRequestContent> {
    /**
     * Идентификатор платформы VK.
     */
    platformName = T_VK;
    /**
     * Универсальные события VK (для валидации addEvent): текст и callback-кнопки.
     */
    supportedEvents: readonly TEventType[] = ['message', 'callback', 'start'];
    /**
     * Известные опции адаптера (для предупреждения о неизвестных ключах — см. BasePlatform).
     */
    protected _knownPlatformOptions: readonly string[] = [
        'vk_api_version',
        'vk_confirmation_token',
        'vk_load_user_info',
        'vk_secret_key',
    ];
    /**
     * VK — чат-платформа (не голосовая).
     */
    isVoice = false;
    /**
     * Лимит запросов/сек для входящего rateLimiter (лимит VK Callback API).
     */
    limit = 30;
    /**
     * Рассылка через `bot.send()`: методы API от имени сообщества — не больше 20 запросов
     * в секунду (иначе ошибка 6 «Too many requests per second»).
     */
    sendLimit = 20;

    /**
     * Предупреждение о выдаче confirmation_token без secret_key показывается один раз.
     */
    #warnedConfirmationWithoutSecret = false;

    /**
     * Сервер Bots Long Poll текущей сессии; `null` — запросить заново перед следующим опросом.
     */
    #longPoll: IVkLongPollServer | null = null;

    /**
     * Номер события, с которого продолжить после смены ключа (ответ `failed: 2`).
     */
    #longPollTs: string | null = null;

    /** @inheritDoc */
    getAttachments(controller: BotController): IAttachment[] {
        return loadAttachments().vkAttachments(controller);
    }

    /**
     * API-фасад VK для `controller.api` (sendPhoto/sendDocument через штатный
     * upload-flow, answerCallback-snackbar). Подключается ядром через контракт
     * `IPlatformAdapter`.
     * @param controller - Контроллер текущего запроса
     */
    createApi(controller: BotController): IControllerApi | null {
        return loadApiFacade().makeVkApi(controller);
    }

    /**
     * Извлекает идентификатор отправленного сообщения из ответа `messages.send`.
     * Для рассылки берёт ID первого получателя из `user_ids`. Принимает также
     * исходный ответ VK в поле `response` или без обёртки.
     * @param result Ответ API VK из запроса отправки
     * @returns Идентификатор сообщения или `null`, если ответ его не содержит
     */
    getSentMessageId(result: unknown): string | number | null {
        let response = result;
        if (typeof result === 'object' && result !== null) {
            if ('response' in result) {
                response = result.response;
            } else if ('user_ids' in result && Array.isArray(result.user_ids)) {
                response = result.user_ids;
            }
        }
        if (Array.isArray(response)) {
            const first = response[0] as { message_id?: unknown } | undefined;
            return typeof first?.message_id === 'number' ? first.message_id : null;
        }
        return typeof response === 'number' ? response : null;
    }

    /**
     * Потолок текста одного сообщения для разбиения длинного ответа — лимит umbot, а не
     * платформы: `messages.send` принимает до 9000 символов.
     * @returns 4096 символов
     */
    getMessageTextLimit(): number {
        return VK_MESSAGE_MAX_LENGTH;
    }

    /**
     * Изменяет текст ранее отправленного сообщения (`messages.edit`).
     * Пространство идентификатора берётся из messageIdScope ссылки.
     * @param ref Ссылка на сообщение
     * @param controller Контроллер с новым текстом
     * @returns Та же ссылка при успехе; `null` при отказе API
     */
    async editMessage(ref: IMessageRef, controller: BotController): Promise<IMessageRef | null> {
        const vkApi = new VkRequest(controller.appContext);
        const text = getChatText(controller.text, controller.tts, controller);
        if (!text) {
            this.appContext?.logWarn(
                'VkAdapter.editMessage(): VK меняет только текст сообщения, а в ответе нет ни текста, ни tts.',
            );
            return null;
        }
        const res = await vkApi.messagesEdit(
            (ref.chatId ?? ref.userId ?? null) as number,
            ref.messageId,
            text,
            ref.messageIdScope,
        );
        return res?.response === 1 || res?.response === true ? ref : null;
    }

    /**
     * Удаляет ранее отправленное сообщение (`messages.delete`, для всех участников).
     * @param ref Ссылка на сообщение
     * @returns `true`, если VK подтвердил удаление
     */
    async deleteMessage(ref: IMessageRef): Promise<boolean> {
        if (!this.appContext) {
            return false;
        }
        const vkApi = new VkRequest(this.appContext);
        return await vkApi.messagesDelete(
            (ref.chatId ?? ref.userId ?? null) as number,
            ref.messageId,
            ref.messageIdScope,
        );
    }

    /**
     * Показывает «печатает» в диалоге (`messages.setActivity` с `type: 'typing'`).
     * Действие живёт несколько секунд или до сообщения бота: обновление
     * индикатора на потоке берёт на себя ядро (`Bot.streaming`).
     * @param controller Контроллер с адресом диалога (`chatId`/`userId`)
     * @returns `true`, если VK подтвердил показ
     */
    async sendTyping(controller: BotController): Promise<boolean> {
        if (!this.appContext) {
            return false;
        }
        const peerId = controller.chatId ?? controller.userId;
        if (peerId == null) {
            return false;
        }
        const vkApi = new VkRequest(this.appContext);
        return await vkApi.messagesSetActivity(peerId as number, 'typing');
    }

    /**
     * Инициализирует адаптер: вызывает базовую инициализацию и переносит
     * опции конструктора (токен, confirmation_token, secret_key, api_version)
     * в конфигурацию платформы.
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
        if (this._platformOptions?.vk_confirmation_token) {
            platformToken.confirmation_token = this._platformOptions
                .vk_confirmation_token as string;
        }
        if (this._platformOptions?.vk_secret_key) {
            platformToken.secret_key = this._platformOptions.vk_secret_key as string;
        }
        if (this._platformOptions?.vk_api_version) {
            platformToken.api_version = this._platformOptions.vk_api_version as string;
        }
    }

    /**
     * Long polling: получает события сообщества через Bots Long Poll API.
     * Сервер и ключ запрашиваются методом `groups.getLongPollServer` (ID сообщества —
     * через `groups.getById` по токену сообщества), затем события читаются запросом
     * `a_check`. События приходят в формате Callback API. Ответы `failed` обрабатываются
     * по протоколу: 1 — новый `ts`, 2 — новый ключ, 3 — новый ключ и `ts`.
     * Имена авторов сообщений пачки загружаются одним запросом `users.get` (если не
     * отключено опцией `vk_load_user_info: false`).
     * Long Poll API должен быть включён в настройках сообщества вместе с нужными типами событий.
     * @param signal Сигнал остановки polling
     * @returns События, `null` — polling невозможен (нет токена, VK отклонил запрос сервера)
     * @example
     * ```ts
     * bot.use(new VkAdapter(process.env.VK_TOKEN));
     * await bot.startPolling(); // ядро вызывает getUpdates в цикле
     * ```
     */
    async getUpdates(signal: AbortSignal): Promise<unknown[] | null> {
        const appContext = this.appContext;
        const token = appContext?.appConfig.tokens[this.platformName]?.token;
        if (!appContext || !token) {
            appContext?.logError(
                'VkAdapter.getUpdates(): не задан токен сообщества (VK_TOKEN) — long polling невозможен.',
            );
            return null;
        }
        if (!this.#longPoll) {
            const server = await this.#getLongPollServer(appContext, token, signal);
            if (!server) {
                return null;
            }
            if (this.#longPollTs !== null) {
                server.ts = this.#longPollTs;
                this.#longPollTs = null;
            }
            this.#longPoll = server;
        }
        const longPoll = this.#longPoll;
        const { POLLING_REQUEST_MARGIN, describePollingError } = loadPolling();
        const request = new Request(appContext);
        request.maxTimeQuery = VK_POLLING_WAIT * 1000 + POLLING_REQUEST_MARGIN;
        request.signal = signal;
        request.get = {
            act: 'a_check',
            key: longPoll.key,
            ts: longPoll.ts,
            wait: String(VK_POLLING_WAIT),
        };
        const res = await request.send<{
            ts?: string | number;
            updates?: unknown[];
            failed?: number;
        }>(longPoll.server);
        if (!res.status || !res.data) {
            throw new Error(describePollingError(res));
        }
        const { failed, ts, updates } = res.data;
        if (failed) {
            if (failed === 1 && ts !== undefined) {
                longPoll.ts = String(ts);
            } else {
                // 2 — истёк ключ (номер события прежний), 3 — потеряны ключ и номер.
                this.#longPollTs = failed === 2 ? longPoll.ts : null;
                this.#longPoll = null;
            }
            return [];
        }
        if (ts !== undefined) {
            longPoll.ts = String(ts);
        }
        if (!Array.isArray(updates)) {
            return [];
        }
        if (this._platformOptions?.vk_load_user_info !== false) {
            await prefetchVkUsers(appContext, updates);
        }
        return updates;
    }

    /**
     * Запрашивает сервер Bots Long Poll сообщества, которому принадлежит токен.
     * @param appContext Контекст приложения
     * @param token Токен сообщества
     * @param signal Сигнал остановки polling
     * @returns Сервер или `null`, если VK отклонил запрос (причина записана в лог)
     */
    async #getLongPollServer(
        appContext: AppContext,
        token: string,
        signal: AbortSignal,
    ): Promise<IVkLongPollServer | null> {
        const groups = await this.#callPollingApi(appContext, token, 'groups.getById', {}, signal);
        if ('apiError' in groups) {
            appContext.logError(
                `VkAdapter.getUpdates(): VK отклонил groups.getById (${groups.apiError}). ` +
                    'Для long polling нужен токен сообщества (VK_TOKEN).',
            );
            return null;
        }
        // С версии API 5.139 ответ — { groups: [...] }, раньше — массив сообществ.
        const list = Array.isArray(groups.response)
            ? groups.response
            : (groups.response as { groups?: unknown[] } | null)?.groups;
        const groupId = (list?.[0] as { id?: number } | undefined)?.id;
        if (!groupId) {
            appContext.logError(
                'VkAdapter.getUpdates(): VK не вернул ID сообщества. Для long polling нужен токен сообщества, а не пользователя.',
            );
            return null;
        }
        const server = await this.#callPollingApi(
            appContext,
            token,
            'groups.getLongPollServer',
            { group_id: String(groupId) },
            signal,
        );
        if ('apiError' in server) {
            appContext.logError(
                `VkAdapter.getUpdates(): VK отклонил groups.getLongPollServer (${server.apiError}). ` +
                    'Включите Long Poll API в настройках сообщества («Работа с API» → «Long Poll API») и отметьте нужные типы событий.',
            );
            return null;
        }
        const data = server.response as Partial<Record<'server' | 'key' | 'ts', unknown>> | null;
        if (!data?.server || !data.key || data.ts === undefined) {
            throw new Error('VK вернул неполные данные сервера Long Poll.');
        }
        return { server: String(data.server), key: String(data.key), ts: String(data.ts) };
    }

    /**
     * Вызывает метод VK API для long polling. Сетевую ошибку бросает (ядро повторит
     * запрос), ошибку API возвращает — повтор с тем же токеном её не исправит.
     * @param appContext Контекст приложения
     * @param token Токен сообщества
     * @param method Метод VK API
     * @param params Параметры метода
     * @param signal Сигнал остановки polling
     * @returns Ответ метода или текст ошибки API
     */
    async #callPollingApi(
        appContext: AppContext,
        token: string,
        method: string,
        params: Record<string, string>,
        signal: AbortSignal,
    ): Promise<TVkPollingApiResult> {
        const { POLLING_REQUEST_MARGIN, describePollingError } = loadPolling();
        const request = new Request(appContext);
        request.maxTimeQuery = POLLING_REQUEST_MARGIN;
        request.signal = signal;
        request.header = { 'Content-Type': 'application/x-www-form-urlencoded' };
        request.postInString = httpBuildQuery({
            ...params,
            access_token: token,
            v:
                (appContext.appConfig.tokens[this.platformName]?.api_version as string) ||
                VK_POLLING_API_VERSION,
        });
        const res = await request.send<{
            response?: unknown;
            error?: { error_code?: number; error_msg?: string };
        }>(VK_API_URL + method);
        if (!res.status || !res.data) {
            throw new Error(describePollingError(res));
        }
        if (res.data.error) {
            return {
                apiError:
                    `${res.data.error.error_code ?? ''} ${res.data.error.error_msg ?? ''}`.trim(),
            };
        }
        return { response: res.data.response };
    }

    /**
     * Проверяет, что входящий запрос принадлежит VK Callback API.
     * Опознаёт запрос по полям `type`, `group_id` и `object`/`secret`.
     * @param query Входящий webhook-запрос
     * @param _headers Заголовки HTTP-запроса (не используются: подпись VK приходит в теле)
     * @returns `true`, если запрос относится к платформе VK
     */
    isPlatformOnQuery(query: IVkRequestContent, _headers?: Record<string, unknown>): boolean {
        if (!query) {
            this.appContext?.logWarn(`VkAdapter.isPlatformOnQuery(): ${EMPTY_QUERY_ERROR}`);

            return false;
        }
        return (
            query.type !== undefined &&
            query.group_id !== undefined &&
            (query.object !== undefined ||
                query.secret !== undefined ||
                query.type === 'confirmation')
        );
    }

    /**
     * Проверяет секретный ключ из тела запроса VK Callback API.
     * Если в настройках группы VK включён «Secret key», он приходит в поле `secret` каждого callback-запроса.
     * Метод сверяет его со значением `secret_key`, сохранённым в конфигурации.
     * Включается автоматически при наличии `secret_key` в `tokens.vk`.
     * Если проверка включена, поле обязательно для всех событий, включая `confirmation`.
     *
     * @param query — тело запроса от VK
     * @param _headers — заголовок от VK
     * @param parsedQuery — то же тело, уже разобранное из JSON фреймворком.
     * @returns `true`, если секрет совпадает или проверка не включена; `false` при отсутствии или несовпадении
     */
    isCorrectQuery(
        query: IVkRequestContent | string,
        _headers?: Record<string, unknown>,
        parsedQuery?: unknown,
    ): boolean {
        const expectedSecret = this.appContext?.appConfig.tokens[this.platformName]?.secret_key as
            string | undefined;
        // Если secret_key не настроен — проверка не требуется
        if (!expectedSecret) {
            return true;
        }
        let content: IVkRequestContent;
        if (
            typeof query === 'string' &&
            parsedQuery &&
            typeof parsedQuery === 'object' &&
            !Array.isArray(parsedQuery)
        ) {
            // Тело уже разобрано фреймворком — второй JSON.parse не нужен.
            content = parsedQuery as IVkRequestContent;
        } else if (typeof query === 'string') {
            try {
                const parsed: unknown = JSON.parse(query);
                if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                    return false;
                }
                content = parsed as IVkRequestContent;
            } catch {
                return false;
            }
        } else {
            content = query;
        }
        if (!content || typeof content !== 'object' || Array.isArray(content)) {
            return false;
        }
        if (!content.secret || typeof content.secret !== 'string') {
            return false;
        }
        // timingSafeEqual внутри хелпера: plain !== уязвимо к тайминг-оракулу,
        // позволяющему побайтово восстановить секрет по времени ответа.
        if (!verifyPlainSecret(String(expectedSecret), content.secret)) {
            this.appContext?.logWarn(
                'VkAdapter.isCorrectQuery(): secret в теле запроса не совпадает с secret_key из конфигурации.',
            );
            return false;
        }
        return true;
    }

    /**
     * VK проверяет поле `secret` в теле запроса против `tokens.vk.secret_key`
     * (задаётся через опцию `vk_secret_key`). Наличие токена доступа проверку
     * секрета не включает.
     */
    isSignatureCheckEnabled(): boolean {
        return Boolean(this.appContext?.appConfig.tokens[this.platformName]?.secret_key);
    }

    /**
     * ID доставки для дедупликации повторов вебхука — `event_id` события.
     * `confirmation` не дедуплицируется: ответ на него — строка подтверждения, а не `ok`.
     * @param query Входящее событие Callback API
     * @returns `event_id` или `null`
     */
    getDeliveryId(query: IVkRequestContent): string | null {
        const eventId = query?.event_id;
        // Объект вместо ID дал бы ключ, который никогда не совпадёт с повтором;
        // нестроковое/нечисловое значение — битый запрос без ID доставки.
        if (
            (typeof eventId !== 'string' && typeof eventId !== 'number') ||
            !eventId ||
            query.type === 'confirmation'
        ) {
            return null;
        }
        return String(eventId);
    }

    /**
     * Заполняет контроллер данными нового сообщения VK.
     */
    #setMessageNew(
        query: IVkRequestContent,
        controller: BotController,
    ): boolean | Promise<boolean> {
        const object = query.object;
        const message = object?.message;
        if (!object || !message) {
            controller.skipAutoReply = true;
            controller.platformOptions.sendInInit = 'ok';
            this.appContext?.logWarn(
                'VkAdapter.setQueryData(): message_new без object.message пропущен как некорректное событие.',
            );
            return true;
        }
        controller.userId = message.from_id;
        getPlatformRequestData<IVkRequestData>(controller, this.platformName).peerId =
            message.peer_id ?? object.peer_id ?? message.from_id;
        // Адрес разговора: peer_id в личном диалоге равен from_id (ключ сессии не
        // меняется), в беседе — идентификатор беседы (независимые разговоры).
        controller.chatId = message.peer_id ?? object.peer_id ?? message.from_id;
        // text приходит от отправителя: нестроковое значение считаем отсутствием
        // текста, чтобы битый апдейт не превращался в TypeError и 5xx.
        const rawText = typeof message.text === 'string' ? message.text : '';
        controller.userCommand = rawText.toLowerCase().trim();
        controller.originalUserCommand = rawText;
        controller.messageId = message.id;
        controller.payload = tryParse(message.payload || null);
        // Кнопка клавиатуры VK приходит обычным сообщением с payload. «Именная» кнопка
        // ({"command":"buy"}) должна срабатывать через addAction — как callback-кнопки
        // Telegram/VK/MAX. Системная кнопка «Начать» ({"command":"start"}) остаётся
        // текстом: боты матчат её по надписи.
        const actionName = getKeyboardActionName(controller.payload);
        if (actionName) {
            controller.userCommand = actionName;
        }
        // После перехода по vk.me/<сообщество>?ref=<параметр> VK кладёт параметр в ref
        // сообщения. Как у MAX: событие start, параметр — в payload.
        if (message.ref) {
            controller.eventType = 'start';
            controller.payload = message.ref;
        }
        // Загрузку имени можно отключить: `new VkAdapter(token, { vk_load_user_info: false })`.
        // Тогда nlu.getUserName() вернёт null, зато на ответ уходит один запрос к VK вместо двух.
        if (this._platformOptions?.vk_load_user_info === false) {
            return true;
        }
        // Имя из кэша подставляем синхронно: промис нужен только для запроса в VK API.
        const cached = peekVkUserInfo(controller.userId as number);
        if (cached !== undefined) {
            if (cached) {
                setThisUserToNlu(controller, { username: null, ...cached });
            }
            return true;
        }
        return this.#loadUserInfo(controller);
    }

    /**
     * Загружает имя пользователя из VK API (с кэшированием) и записывает его в NLU.
     * @param controller Контроллер запроса
     * @returns Всегда `true`: без имени запрос обрабатывается как обычно
     */
    async #loadUserInfo(controller: BotController): Promise<boolean> {
        const user = await getVkUserInfo(
            this.appContext ?? controller.appContext,
            controller.userId as number,
        );
        if (user) {
            // setThisUserToNlu сам пропустит запись, если VK не вернул полей.
            setThisUserToNlu(controller, { username: null, ...user });
        }
        return true;
    }

    /**
     * Заполняет контроллер данными callback-кнопки VK.
     */
    #setMessageEvent(query: IVkRequestContent, controller: BotController): boolean {
        if (!query.object?.payload) {
            // Битый callback без payload обработать невозможно, но ответ обязан быть
            // успешным: на 4xx VK Callback API повторяет событие. Помечаем событие
            // как не требующее ответа и подтверждаем его статусом 200.
            controller.skipAutoReply = true;
            controller.platformOptions.sendInInit = 'ok';
            controller.userId = query.object?.user_id ?? null;
            this.appContext?.log(
                'VkAdapter.setQueryData(): message_event без payload пропущен без ответа.',
            );
            return true;
        }
        controller.eventType = 'callback';
        // Нормализуем payload кнопки в имя действия: 'buy' или {"command":"buy"}
        // превращаются в userCommand='buy' и срабатывают через addAction/команду.
        controller.userCommand = normalizeActionPayload(query.object.payload);
        // Оригинальную команду тоже заполняем: во всех остальных ветках она есть,
        // и бизнес-логика, читающая originalUserCommand, на callback-кнопках получала null.
        controller.originalUserCommand =
            typeof query.object.payload === 'string'
                ? query.object.payload
                : JSON.stringify(query.object.payload);
        controller.userId = query.object.user_id as number;
        const requestData = getPlatformRequestData<IVkRequestData>(controller, this.platformName);
        requestData.peerId = query.object.peer_id ?? query.object.user_id ?? 0;
        controller.chatId = query.object.peer_id ?? query.object.user_id ?? null;
        controller.payload = tryParse(query.object.payload);
        controller.messageId = query.object.conversation_message_id || 0;
        controller.platformOptions.messageIdScope = 'conversation';
        // exactOptionalPropertyTypes: eventId заполняем только фактическим значением.
        if (query.object.event_id !== undefined) {
            requestData.eventId = query.object.event_id;
        }
        return true;
    }

    /**
     * Разбирает событие VK Callback API (confirmation / message_new / message_event)
     * и наполняет контроллер данными; прочие события помечаются skipAutoReply.
     * @param query Входящий webhook-запрос VK Callback API
     * @param controller Контроллер приложения
     * @returns `true`, если запрос успешно разобран
     */
    setQueryData(query: IVkRequestContent, controller: BotController): boolean | Promise<boolean> {
        if (!this.appContext) {
            return false;
        }
        if (!query) {
            controller.platformOptions.error = `VkAdapter.setQueryData(): ${EMPTY_QUERY_ERROR}`;
            return false;
        }
        controller.requestObject = query;
        switch (query.type) {
            case 'confirmation': {
                // Токен подтверждения вебхука: приоритет у опции конструктора,
                // запасной вариант — конфигурация (tokens.vk.confirmation_token),
                // куда попадает в том числе env-переменная VK_CONFIRMATION_TOKEN
                // (нужно для настройки через .env/process.env и fullPlatforms).
                const confirmToken =
                    this._platformOptions?.vk_confirmation_token ??
                    this.appContext.appConfig.tokens?.[this.platformName]?.confirmation_token;
                if (confirmToken === undefined || confirmToken === null || confirmToken === '') {
                    // Подтвердить сервер без токена нельзя. Отвечаем без бизнес-логики
                    // (иначе запрос ушёл бы в middleware, fallback и messages.send
                    // с пустым адресатом) и объясняем причину в логе.
                    this.appContext.logError(
                        'VkAdapter.setQueryData(): VK запросил подтверждение сервера, но confirmation_token ' +
                            'не задан. Укажите vk_confirmation_token в опциях VkAdapter, ' +
                            'tokens.vk.confirmation_token в конфигурации или VK_CONFIRMATION_TOKEN в окружении.',
                    );
                    controller.skipAutoReply = true;
                    controller.platformOptions.sendInInit = 'ok';
                    return true;
                }
                return this.#confirmWebhook(controller, confirmToken);
            }

            case 'message_new':
                return this.#setMessageNew(query, controller);

            case 'message_event':
                return this.#setMessageEvent(query, controller);

            default:
                // Прочие события группы (message_reply, message_allow, group_join, like_add и т.п.)
                // ответа не требуют, но должны получить "ok": на ошибки VK Callback API
                // после нескольких неудач отключает сервер как нерабочий.
                // sendInInit подтверждает событие до бизнес-логики: иначе
                // message_reply (приходит на каждое исходящее сообщение бота)
                // и прочие события прогоняли бы middleware и fallback-команду.
                controller.skipAutoReply = true;
                controller.platformOptions.sendInInit = 'ok';
                if (query.object && typeof query.object === 'object') {
                    const object = query.object as unknown as Record<string, unknown>;
                    controller.userId =
                        (object.user_id as number) ?? (object.from_id as number) ?? null;
                }
                this.appContext?.log(
                    `VkAdapter.setQueryData(): событие "${escapeLogText(query.type)}" не требует ответа и было пропущено.`,
                );
                return true;
        }
    }

    /**
     * Отвечает VK токеном подтверждения вебхука.
     *
     * Без `secret_key` токен получит любой, кто знает URL, поэтому адаптер
     * предупреждает об этом один раз; возвращать `ok` вместо токена нельзя —
     * VK не подтвердит Callback-сервер.
     * @param controller Контроллер текущего запроса
     * @param confirmToken Токен подтверждения из опций или конфигурации
     * @returns Всегда true: подтверждение не проходит бизнес-логику
     */
    #confirmWebhook(controller: BotController, confirmToken: unknown): true {
        const secretConfigured = Boolean(
            this._platformOptions?.vk_secret_key ||
            this.appContext!.appConfig.tokens?.[this.platformName]?.secret_key,
        );
        if (!secretConfigured && !this.#warnedConfirmationWithoutSecret) {
            this.#warnedConfirmationWithoutSecret = true;
            this.appContext!.logWarn(
                'VkAdapter.setQueryData(): confirmation_token выдан без проверки secret_key — ' +
                    'любой, кто знает URL вебхука, получит токен. Задайте vk_secret_key в опциях, ' +
                    'tokens.vk.secret_key или VK_SECRET_KEY в окружении.',
            );
        }
        controller.platformOptions.sendInInit = String(confirmToken);
        return true;
    }

    /**
     * Формирует вложение карточки с защитой от исключений слоя БД/API.
     *
     * cardProcessing асинхронный (upload картинок в VK): его сбой не должен
     * ронять весь ответ в 500 — серия 5xx отключает вебхук VK Callback API.
     *
     * @param controller Контроллер текущего запроса
     * @returns Карточка либо массив вложений, либо `null` при ошибке/пустой карточке
     */
    async #getCardAttachSafe(controller: BotController): Promise<IVkCard | string[] | null> {
        try {
            return await controller.card.getCards(cardProcessing, controller);
        } catch (e) {
            this.appContext?.logError(
                `VkAdapter.getContent(): ошибка формирования карточки, сообщение отправлено без неё. Текст ошибки: "${e instanceof Error ? e.message : String(e)}"`,
                { error: e },
            );
            return null;
        }
    }

    /**
     * Записывает карточку в параметры messagesSend: карусель — в `template`,
     * одиночные вложения (string[]) — в `attachments`.
     *
     * @param attach Результат cardProcessing (IVkCard либо массив вложений)
     * @param params Параметры исходящего сообщения (мутируется)
     */
    #applyCardToParams(attach: IVkCard | string[], params: IVkParams): void {
        if ((attach as IVkCard).type !== undefined) {
            params.template = attach;
            return;
        }
        const attachments = attach as string[];
        if (attachments.length) {
            params.attachments = attachments;
        }
    }

    /**
     * Возвращает JSON клавиатуры ВКонтакте для текущего ответа.
     *
     * @param controller Контроллер текущего запроса
     * @returns JSON клавиатуры либо `null`, если клавиатуру трогать не нужно
     */
    #buildKeyboard(controller: BotController): string | null {
        if (!controller.isButtonsInit()) {
            return null;
        }
        const keyboard = controller.buttons.getButtonJson((buttons) =>
            buttonProcessing(buttons, this.appContext),
        );
        if (keyboard) {
            return keyboard;
        }
        // Клавиатура ВК сохраняется в диалоге до явной замены. Убрать её можно
        // только отправив клавиатуру с пустым списком кнопок.
        return controller.buttons.isRemove
            ? JSON.stringify({ one_time: false, buttons: [] })
            : null;
    }

    /**
     * Формирует и отправляет ответ VK: сообщения, callback-события
     * (sendMessageEvent/show_snackbar), карточки, клавиатуру и звуки.
     * @param controller Контроллер приложения
     * @returns Тело ответа для webhook ('ok')
     */
    getContent(controller: BotController): string | Promise<string> {
        // Без автоответа отвечать нечем — без промиса и без async-кадра.
        return controller.skipAutoReply ? 'ok' : this.#sendContent(controller);
    }

    /** Не считает отказом API ответ без текста и вложений. */
    #markEmptyContent(controller: BotController, text: string, params: object): void {
        if (!text.trim() && Object.keys(params).length === 0) {
            this.markEmptyResponse(controller);
        }
    }

    /**
     * Параметры цитирования для `messages.send`.
     *
     * Для глобального `message_id` используется `reply_to`; для
     * `conversation_message_id` (callback-события) VK требует `forward` с
     * `is_reply` и массивом `conversation_message_ids`.
     * @param controller Контроллер с целью ответа
     * @param peerId Адресат сообщения
     * @returns Параметры `reply_to`/`forward` или null, если цель не задана/некорректна
     */
    #getReplyParams(
        controller: BotController,
        peerId: string | number,
    ): Pick<IVkParams, 'reply_to' | 'forward'> | null {
        const replyTo = controller.platformOptions.replyToMessageId;
        if (replyTo === undefined) {
            return null;
        }
        const messageId = toPositiveVkInteger(replyTo);
        if (messageId === null) {
            controller.appContext.logWarn(
                'VkAdapter.getContent(): replyToMessageId не является положительным целым — сообщение отправлено без цитирования.',
            );
            return null;
        }
        if (controller.platformOptions.replyToMessageIdScope === 'conversation') {
            const peer = toVkInteger(peerId);
            if (peer === null) {
                controller.appContext.logWarn(
                    'VkAdapter.getContent(): для ответа на сообщение диалога нужен числовой peer_id — сообщение отправлено без цитирования.',
                );
                return null;
            }
            return {
                forward: JSON.stringify({
                    peer_id: peer,
                    conversation_message_ids: [messageId],
                    is_reply: true,
                }),
            };
        }
        return { reply_to: messageId };
    }

    /**
     * Добавляет параметры цитирования к сообщению, если у него есть содержимое.
     * @param controller Контроллер с целью ответа
     * @param peerId Адресат сообщения
     * @param text Текст сообщения
     * @param params Параметры, которые будут переданы в `messages.send`
     */
    #applyReplyParams(
        controller: BotController,
        peerId: string | number,
        text: string,
        params: IVkParams,
    ): void {
        if (!text && Object.keys(params).length === 0) {
            return;
        }
        const replyParams = this.#getReplyParams(controller, peerId);
        if (replyParams) {
            Object.assign(params, replyParams);
        }
    }

    /**
     * Добавляет звуки ответа к параметрам сообщения VK.
     * Сбой слоя звука не роняет ответ: сообщение уходит без звука.
     * @param controller Контроллер запроса
     * @param params Параметры messages.send
     */
    async #applySoundAttachments(controller: BotController, params: IVkParams): Promise<void> {
        if (!shouldProcessChatSound(controller, this.platformName)) {
            return;
        }
        try {
            const attach = await controller.sound.getSounds(
                controller.tts,
                soundProcessing,
                controller,
            );
            const attachments = [
                ...(Array.isArray(attach) ? attach : []),
                ...(params.attachments || []),
            ];
            if (attachments.length) {
                params.attachments = attachments;
            }
        } catch (error) {
            controller.appContext.logError(
                `VkAdapter.getContent(): ошибка обработки звука, сообщение отправлено без звука. Текст ошибки: "${error instanceof Error ? error.message : String(error)}"`,
                { error },
            );
        }
    }

    /**
     * Отправляет ответ в VK API (часть {@link getContent}).
     * @param controller Контроллер приложения
     * @returns Тело ответа для webhook ('ok')
     */
    async #sendContent(controller: BotController): Promise<string> {
        const vkApi = new VkRequest(this.appContext as AppContext);
        const requestData = getPlatformRequestData<IVkRequestData>(controller, this.platformName);
        // Проактивная отправка (bot.send/sendTo с контроллером callback-запроса)
        // не должна повторно подтверждать чужое событие и слать answer новому адресату.
        const eventId =
            controller.platformOptions.isProactive === true
                ? undefined
                : (requestData.eventId ?? controller.platformOptions.eventId);
        const callbackPeerId = requestData.peerId ?? controller.userId ?? undefined;

        // Для callback-кнопок (message_event) отправляем sendMessageEvent вместо messagesSend.
        // Если в процессе обработки возникла ошибка — показываем её пользователю через show_snackbar
        // и не отправляем обычное сообщение.
        if (eventId) {
            const callbackError =
                controller.platformOptions.error || controller.platformOptions.handlerError;
            if (callbackError) {
                await vkApi.sendMessageEvent(
                    controller.userId as string,
                    eventId,
                    {
                        type: 'show_snackbar',
                        text: Text.resize(callbackError, 90),
                    },
                    callbackPeerId,
                );
                return 'ok';
            }
            if (!requestData.callbackAnswered) {
                await vkApi.sendMessageEvent(
                    controller.userId as string,
                    eventId,
                    undefined,
                    callbackPeerId,
                );
            }
        }

        const params: IVkParams = {};
        if (controller.isCardInit() && controller.card.images.length) {
            // cardProcessing асинхронный (upload картинок в VK), сбой слоя
            // БД/API не должен ронять весь ответ в 500 — серия 5xx отключает
            // вебхук VK Callback API. Деградируем: сообщение без карточки.
            const attach = await this.#getCardAttachSafe(controller);
            if (attach) {
                this.#applyCardToParams(attach, params);
            }
        }
        const keyboard = this.#buildKeyboard(controller);
        if (keyboard) {
            if (params.template === undefined) {
                params.keyboard = keyboard;
            } else {
                controller.appContext.logWarn(
                    'VkAdapter.getContent(): клавиатура не отправлена — VK не принимает keyboard вместе с шаблоном карточки (template).',
                );
            }
        }
        await this.#applySoundAttachments(controller, params);
        // Если заполнен только tts, используем его как текст сообщения:
        // иначе общая с голосовой платформой логика оставляла бы ВК без ответа.
        let text = getChatText(controller.text, controller.tts, controller);
        if (!text && params.template !== undefined) {
            text = this.#getCarouselText(controller);
        }
        // Адресат проактивной отправки — аргумент send()/sendTo() (в options.chatId):
        // peerId входящего запроса принадлежит чату этого запроса, а не получателю.
        const peerId = (
            controller.platformOptions.isProactive
                ? (controller.platformOptions.chatId ?? controller.userId)
                : (requestData.peerId ?? controller.userId)
        ) as string;
        this.#markEmptyContent(controller, text, params);
        this.#applyReplyParams(controller, peerId, text, params);
        const sent = await vkApi.messagesSend(peerId, text, params);
        this.checkSendResult(controller, sent);
        return 'ok';
    }

    /**
     * Текст сообщения для карусели, когда ответ не содержит текста.
     *
     * VK требует непустой `message` в сообщении с каруселью и без него
     * отклоняет всё сообщение. Берём заголовок карточки, затем заголовок или
     * описание первого элемента, затем подпись первой кнопки; если нет и их —
     * предупреждаем (VK ответит ошибкой).
     *
     * @param controller Контроллер приложения
     * @returns Текст для сообщения с каруселью (пустой, если взять неоткуда)
     */
    #getCarouselText(controller: BotController): string {
        const firstImage = controller.card.images[0];
        const text =
            controller.card.title?.trim() ||
            firstImage?.title?.trim() ||
            firstImage?.desc?.trim() ||
            firstImage?.button?.buttons[0]?.title?.trim() ||
            controller.card.button.buttons[0]?.title?.trim() ||
            '';
        if (!text) {
            controller.appContext.logWarn(
                'VkAdapter.getContent(): VK требует текст сообщения для карусели, а в ответе нет ни текста, ни заголовка карточки — сообщение будет отклонено.',
            );
        }
        return text;
    }

    /**
     * @deprecated Совместимый legacy-шим; классификация идёт по полю `isVoice` экземпляра.
     */
    static isVoice(): boolean {
        return false;
    }

    /**
     * Формирует пример webhook-запроса VK (событие message_new)
     * для локального тестирования (BotTest).
     * @param query Текст команды пользователя
     * @param userId Идентификатор пользователя (from_id)
     * @param count Номер сообщения (id)
     * @returns Заготовка VK Callback API с детерминированным `event_id`
     */
    getQueryExample(query: string, userId: string, count: number): Record<string, unknown> {
        return {
            type: 'message_new',
            // group_id обязателен: isPlatformOnQuery распознаёт VK по этому полю
            group_id: 1,
            event_id: `local-${userId}-${count}`,
            object: {
                message: {
                    from_id: queryExampleUserId(userId, this.platformName, (m) =>
                        this.appContext?.logWarn(m),
                    ),
                    text: query,
                    id: count,
                },
            },
        };
    }
}
