/**
 * Готовый плагин истории сообщений: автоматическая запись входящих и исходящих,
 * ручной доступ с пагинацией, retention и сменное хранилище.
 *
 * Плагин работает поверх публичного API: `bot.onTurn` даёт стадии `beforeTurn`
 * и `afterSave`, а хранение вынесено в `IMessageHistoryStore`. Ядро не знает об
 * истории; без `bot.use(history.plugin)` плагин не делает ничего.
 *
 * @module extPlugins/messageHistory
 * @group Дополнительные плагины
 */
import { BotController } from '../../controller';
import { createPlugin } from '../../core/plugin';
import type { AppContext } from '../../core/AppContext';
import type { IPluginFn } from '../../core/interfaces/IBot';
import type { IAfterSaveContext, IBeforeTurnContext } from '../../core/interfaces/ITurnHooks';
import { BotUnsupportedError } from '../../core/utils/errors';
import { formatSessionKey } from '../../core/utils/sessionKey';
import { isPromise } from '../../utils/isPromise';
import { getCrypto } from '../../utils/lazyModule';
import { DbMessageHistoryStore } from './DbMessageHistoryStore';
import { MemoryMessageHistoryStore } from './MemoryMessageHistoryStore';
import type {
    IHistoryAppend,
    IHistoryListOptions,
    IHistoryMessage,
    IHistoryPage,
    IHistoryPatch,
    IHistoryScope,
    IHistoryTrimPolicy,
    IMessageHistory,
    IMessageHistoryOptions,
    IMessageHistoryStore,
    THistoryRole,
    THistoryTarget,
} from './types';

/** Значения по умолчанию. */
const DEFAULT_MAX_MESSAGES = 100;
const DEFAULT_TRIM_EVERY = 32;
const DEFAULT_STORE_TIMEOUT_MS = 5000;
const DEFAULT_MAX_PENDING_WRITES = 1000;
const DEFAULT_MAX_TEXT_CHARS = 4096;
const DEFAULT_MAX_CONVERSATIONS = 1000;
/** Предел задержки setTimeout/setInterval в Node (2^31 − 1 мс): большее значение срабатывает через 1 мс. */
const MAX_TIMER_MS = 2 ** 31 - 1;
const DEFAULT_EVENTS: readonly string[] = [
    'message',
    'photo',
    'voice',
    'video',
    'document',
    'callback',
    'channel_post',
    'start',
];
const FAILURE_LOG_INTERVAL_MS = 60_000;
const EMPTY_PAGE: IHistoryPage = Object.freeze({
    messages: [],
    hasMore: false,
    nextBefore: null,
});

/**
 * Стандартный ключ разговора — та же схема, что у сессии в ядре:
 * `userId` для личного чата, `userId_chatId[_threadId]` для группы/треда.
 * @param controller Контроллер запроса
 * @returns Ключ разговора
 */
function defaultConversationKey(controller: BotController): string {
    const custom = controller.appContext?.appConfig?.conversationKey;
    if (custom) {
        return custom(controller);
    }
    const userId = controller.userId;
    if (userId === null || userId === undefined || userId === '') {
        return '';
    }
    return formatSessionKey(
        userId,
        controller.chatId,
        controller.threadId,
        !!controller.appContext?.database?.adapter,
    );
}

/**
 * Нормализованные настройки плагина.
 */
interface IResolvedHistoryOptions {
    readonly maxMessages: number;
    readonly maxAgeMs: number;
    readonly trimEvery: number;
    readonly awaitWrites: boolean;
    readonly storeTimeoutMs: number;
    readonly maxPendingWrites: number;
    readonly maxTextChars: number;
    readonly maxConversations: number;
    readonly incoming: boolean;
    readonly outgoing: boolean;
    readonly events: ReadonlySet<string>;
    readonly conversationKey?: (controller: BotController) => string;
}

/**
 * Нормализует `storeTimeoutMs`: 0 и бесконечность — без таймаута, отрицательное
 * и NaN — значение по умолчанию, слишком большое ограничивается пределом таймера.
 * @param raw Значение из настроек
 * @returns Таймаут в мс (0 — без таймаута)
 */
function resolveStoreTimeout(raw: number | undefined): number {
    if (typeof raw !== 'number' || Number.isNaN(raw) || raw < 0) {
        return DEFAULT_STORE_TIMEOUT_MS;
    }
    if (raw === 0 || !Number.isFinite(raw)) {
        return 0;
    }
    return Math.min(Math.max(1, Math.floor(raw)), MAX_TIMER_MS);
}

/**
 * Нормализует положительный целочисленный лимит: дробь округляется вниз до целого ≥ 1,
 * нечисловое, неконечное и неположительное значение даёт значение по умолчанию.
 * @param raw Значение из настроек
 * @param fallback Значение по умолчанию
 * @returns Целое число ≥ 1
 */
function resolvePositiveInt(raw: number | undefined, fallback: number): number {
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
        return fallback;
    }
    return Math.max(1, Math.floor(raw));
}

/**
 * Приводит пользовательские настройки к значениям по умолчанию.
 * @param options Настройки `createMessageHistory`
 * @returns Полные настройки
 */
function resolveOptions(options: IMessageHistoryOptions): IResolvedHistoryOptions {
    const record = options.record ?? {};
    const events = record.events ?? DEFAULT_EVENTS;
    const trimEvery = options.trimEvery;
    return {
        maxMessages:
            typeof options.maxMessages === 'number' && options.maxMessages >= 0
                ? Math.floor(options.maxMessages)
                : DEFAULT_MAX_MESSAGES,
        maxAgeMs:
            typeof options.maxAgeMs === 'number' && options.maxAgeMs > 0 ? options.maxAgeMs : 0,
        trimEvery: resolvePositiveInt(trimEvery, DEFAULT_TRIM_EVERY),
        awaitWrites: options.awaitWrites !== false,
        storeTimeoutMs: resolveStoreTimeout(options.storeTimeoutMs),
        maxPendingWrites: resolvePositiveInt(options.maxPendingWrites, DEFAULT_MAX_PENDING_WRITES),
        maxTextChars: resolvePositiveInt(options.maxTextChars, DEFAULT_MAX_TEXT_CHARS),
        maxConversations:
            typeof options.maxConversations === 'number' &&
            Number.isFinite(options.maxConversations) &&
            options.maxConversations >= 1
                ? Math.floor(options.maxConversations)
                : DEFAULT_MAX_CONVERSATIONS,
        incoming: record.incoming !== false,
        outgoing: record.outgoing !== false,
        events: new Set(events),
        ...(options.conversationKey ? { conversationKey: options.conversationKey } : {}),
    };
}

/**
 * Реализация {@link IMessageHistory}.
 */
class MessageHistory implements IMessageHistory {
    readonly plugin: IPluginFn;
    readonly #options: IResolvedHistoryOptions;
    readonly #configuredStore: IMessageHistoryOptions['store'];
    readonly #scopes = new WeakMap<BotController, IHistoryScope | null>();
    /** Контроллеры, чьё входящее сообщение записано в текущем turn. */
    readonly #incomingRecorded = new WeakSet<BotController>();
    readonly #trimCounters = new Map<string, Map<string, number>>();
    readonly #trimScopes: Pick<IHistoryScope, 'platform' | 'conversationKey'>[] = [];
    #trimCursor = 0;
    readonly #chains = new Map<string, Map<string, Promise<void>>>();
    #appContext: AppContext | null = null;
    #store: IMessageHistoryStore | null = null;
    readonly #cancelTimedReads = new Set<() => void>();
    #pending = 0;
    #lastAt = 0;
    #closed = false;
    #failureLoggedAt = Number.NEGATIVE_INFINITY;
    #failureSuppressed = 0;

    /**
     * @param options Настройки плагина
     */
    constructor(options: IMessageHistoryOptions) {
        this.#options = resolveOptions(options);
        this.#configuredStore = options.store;
        this.plugin = createPlugin((appContext, bot) => {
            if (!this.#attach(appContext)) {
                return;
            }
            const off = bot.onTurn({
                beforeTurn: (context: IBeforeTurnContext): void => this.#beforeTurn(context),
                afterSave: (context: IAfterSaveContext): void | Promise<void> =>
                    this.#afterSave(context),
            });
            return async (): Promise<void> => {
                off();
                await this.close();
            };
        });
    }

    /**
     * Подключает store. Повторный `bot.use(history.plugin)` ничего не меняет.
     * @param appContext Контекст приложения
     * @returns `true`, если плагин подключён впервые
     */
    #attach(appContext: AppContext): boolean {
        if (this.#appContext !== null) {
            return false;
        }
        this.#appContext = appContext;
        const configured = this.#configuredStore;
        if (typeof configured === 'function') {
            this.#store = configured(appContext);
        } else if (configured) {
            this.#store = configured;
        } else if (appContext.database.adapter) {
            this.#store = new DbMessageHistoryStore(appContext);
        } else {
            this.#store = new MemoryMessageHistoryStore({
                maxConversations: this.#options.maxConversations,
            });
            appContext.logWarn(
                'MessageHistory: DB-адаптер не подключён — история хранится в памяти процесса, ' +
                    'теряется при перезапуске и не разделяется между репликами. ' +
                    'Подключите DB-адаптер или передайте свой store.',
            );
        }
        return true;
    }

    /**
     * Возвращает store или объясняет, почему его нет.
     * @returns Подключённое хранилище
     * @throws BotUnsupportedError Плагин не подключён или закрыт
     */
    #requireStore(): IMessageHistoryStore {
        if (this.#closed) {
            throw new BotUnsupportedError('История сообщений закрыта.');
        }
        const store = this.#store;
        if (!store) {
            throw new BotUnsupportedError(
                'История сообщений не подключена: вызовите bot.use(history.plugin).',
            );
        }
        return store;
    }

    /**
     * Определяет область истории с учётом ключа плагина.
     * @param controller Контроллер запроса
     * @param platform Платформа запроса
     * @param sessionKey Ключ сессии из хука; вне turn вычисляется по контроллеру
     * @returns Область или `null` без ключа разговора
     */
    #resolveScope(
        controller: BotController,
        platform: string | null,
        sessionKey?: string | null,
    ): IHistoryScope | null {
        const conversationKey =
            this.#options.conversationKey?.(controller) ??
            (sessionKey === undefined ? defaultConversationKey(controller) : sessionKey);
        if (!platform || !conversationKey) {
            return null;
        }
        const scope: IHistoryScope = {
            platform,
            conversationKey,
            ...(controller.userId !== null && controller.userId !== undefined
                ? { userId: controller.userId }
                : {}),
            ...(controller.chatId !== null && controller.chatId !== undefined
                ? { chatId: controller.chatId }
                : {}),
            ...(controller.threadId !== null && controller.threadId !== undefined
                ? { threadId: controller.threadId }
                : {}),
        };
        if (this.#store instanceof DbMessageHistoryStore) {
            this.#store.bindScope(scope);
        }
        return scope;
    }

    /**
     * Строит область по контроллеру вне хука.
     * @param controller Контроллер запроса
     * @returns Область истории
     * @throws BotUnsupportedError Без платформы/пользователя и ключа разговора
     */
    #scopeFromController(controller: BotController): IHistoryScope {
        // Готовую область turn'а переиспользуем, только если контроллер не
        // переиспользовали после clearStoreData: иначе userId/chatId сменились
        // и старый scope указал бы на чужой разговор.
        const cached = this.#scopes.get(controller);
        const scope =
            cached &&
            cached.platform === controller.appType &&
            (cached.userId ?? null) === (controller.userId ?? null) &&
            (cached.chatId ?? null) === (controller.chatId ?? null) &&
            (cached.threadId ?? null) === (controller.threadId ?? null)
                ? cached
                : this.#resolveScope(controller, controller.appType);
        if (!scope) {
            throw new BotUnsupportedError(
                'Не удалось определить область истории: нужен platform и conversationKey.',
            );
        }
        return scope;
    }

    /**
     * Разрешает адрес истории.
     * @param target Контроллер или готовый scope
     * @returns Область истории
     */
    #resolveTarget(target: THistoryTarget): IHistoryScope {
        if (target instanceof BotController) {
            return this.#scopeFromController(target);
        }
        if (!target.platform || !target.conversationKey) {
            throw new BotUnsupportedError(
                'Область истории должна содержать platform и conversationKey.',
            );
        }
        if (this.#store instanceof DbMessageHistoryStore) {
            // Один и тот же адрес приложения можно использовать после смены БД.
            const scope = {
                ...target,
                platform: target.platform,
                conversationKey: target.conversationKey,
            };
            this.#store.bindScope(scope);
            return scope;
        }
        return target;
    }

    /**
     * Нормализует текст: пустой отбрасывается, длинный обрезается.
     * @param text Исходный текст
     * @returns Текст для сохранения или `''`
     */
    #normalizeText(text: string | null | undefined): string {
        if (typeof text !== 'string') {
            return '';
        }
        const value = text.trim();
        if (value.length === 0) {
            return '';
        }
        if (value.length <= this.#options.maxTextChars) {
            return value;
        }
        // Не разрезаем суррогатную пару: одиночный суррогат портит Unicode в истории и БД.
        let end = this.#options.maxTextChars;
        const last = value.charCodeAt(end - 1);
        if (last >= 0xd800 && last <= 0xdbff) {
            end--;
        }
        return value.slice(0, end);
    }

    /**
     * Учитывает явное время ручной записи в монотонной последовательности.
     * @param at Время из `append`; `undefined` — текущее
     * @returns Время записи
     */
    #acceptAt(at: number | undefined): number {
        if (typeof at !== 'number' || !Number.isFinite(at)) {
            return this.#nextAt();
        }
        this.#lastAt = Math.max(this.#lastAt, at);
        return at;
    }

    /**
     * Возвращает строго возрастающее время записи.
     *
     * `Date.now()` имеет разрешение 1 мс: несколько сообщений одного turn'а и
     * быстрые turn'ы получали одинаковый `at`, и порядок «пользователь → ответ»
     * терялся при сортировке. Счётчик сдвигает время на единицы мс, сохраняя
     * формат epoch ms.
     * @returns Метка времени для следующей записи
     */
    #nextAt(): number {
        const now = Date.now();
        this.#lastAt = now > this.#lastAt ? now : this.#lastAt + 1;
        return this.#lastAt;
    }

    /**
     * Создаёт id записи: стабильный для известного сообщения платформы,
     * случайный для остальных.
     * @param kind Направление (`in`/`out`)
     * @param scope Область истории
     * @param platformMessageId Идентификатор сообщения платформы
     * @param sessionId Область счётчика голосовой платформы
     * @returns Уникальный id
     */
    #makeId(
        kind: 'in' | 'out',
        scope: IHistoryScope,
        platformMessageId: string | number | null,
        sessionId = '',
    ): string {
        if (platformMessageId !== null && platformMessageId !== undefined) {
            return (
                kind +
                getCrypto()
                    .createHash('sha256')
                    .update(kind)
                    .update('\0')
                    .update(scope.platform)
                    .update('\0')
                    .update(scope.conversationKey)
                    .update('\0')
                    .update(String(platformMessageId))
                    .update(sessionId ? '\0' + sessionId : '')
                    .digest('hex')
                    .slice(0, 40)
            );
        }
        return kind + '_' + Date.now().toString(36) + '_' + getCrypto().randomUUID().slice(0, 13);
    }

    /**
     * Собирает сообщение истории.
     * @param kind Направление
     * @param scope Область
     * @param role Роль
     * @param text Текст
     * @param at Время
     * @param platformMessageId Идентификатор на платформе
     * @param eventType Событие
     * @param sessionId Область счётчика голосовой платформы
     * @returns Сообщение
     */
    #makeMessage(
        kind: 'in' | 'out',
        scope: IHistoryScope,
        role: THistoryRole,
        text: string,
        at: number,
        platformMessageId: string | number | null,
        eventType: string,
        sessionId = '',
    ): IHistoryMessage {
        return {
            id: this.#makeId(kind, scope, platformMessageId, sessionId),
            role,
            text,
            at,
            ...(platformMessageId !== null && platformMessageId !== undefined
                ? { platformMessageId }
                : {}),
            ...(eventType ? { eventType } : {}),
        };
    }

    /**
     * Извлекает область счётчика сообщений голосовой платформы.
     * @param request Входящий запрос платформы
     * @returns ID сессии или пустая строка, если его нет
     */
    #getVoiceSessionId(request: unknown): string {
        const session =
            request && typeof request === 'object' && 'session' in request ? request.session : null;
        return session &&
            typeof session === 'object' &&
            'session_id' in session &&
            typeof session.session_id === 'string'
            ? session.session_id
            : '';
    }

    /**
     * Фиксирует область на весь turn перед записью входящего сообщения или правки.
     * @param context Контекст хука
     */
    #beforeTurn(context: IBeforeTurnContext): void {
        if (this.#closed) {
            return;
        }
        const controller = context.controller;
        this.#scopes.delete(controller);
        this.#incomingRecorded.delete(controller);
        const scope = this.#resolveScope(controller, context.platform, context.conversationKey);
        this.#scopes.set(controller, scope);
        if (!scope || !this.#options.incoming) {
            return;
        }
        if (controller.eventType === 'message_edited') {
            this.#recordEdit(scope, controller);
            return;
        }
        if (!this.#options.events.has(controller.eventType)) {
            return;
        }
        const text = this.#normalizeText(controller.originalUserCommand ?? controller.userCommand);
        if (!text) {
            return;
        }
        const at = this.#nextAt();
        const isVoice = controller.appContext.platforms[scope.platform]?.isVoice;
        const sessionId = isVoice ? this.#getVoiceSessionId(controller.requestObject) : '';
        // Стабильный id только там, где сообщение платформы однозначно
        // идентифицирует запись: callback несёт id сообщения бота.
        const deterministic =
            (controller.eventType === 'message' || controller.eventType === 'channel_post') &&
            controller.messageId !== null &&
            (!isVoice || sessionId !== '');
        const message = this.#makeMessage(
            'in',
            scope,
            'user',
            text,
            at,
            deterministic ? controller.messageId : null,
            controller.eventType,
            isVoice ? sessionId : '',
        );
        void this.#schedule(scope, async (): Promise<void> => {
            // Признак ставится после успешной записи: LLM-коннектор,
            // дождавшись очереди, увидит и запись, и признак. При отказе store
            // он добавит текущий ввод в контекст сам — иначе ответ был бы по
            // старому контексту.
            if (await this.#appendAndTrim(scope, [message])) {
                this.#incomingRecorded.add(controller);
            }
        });
    }

    /**
     * Правка сообщения: обновляет существующую запись, не добавляя дубль.
     * @param scope Область
     * @param controller Контроллер
     */
    #recordEdit(scope: IHistoryScope, controller: BotController): void {
        const messageId = controller.messageId;
        if (messageId === null || messageId === undefined) {
            return;
        }
        const text = this.#normalizeText(controller.originalUserCommand ?? controller.userCommand);
        if (!text) {
            return;
        }
        const id = this.#makeId('in', scope, messageId);
        void this.#schedule(scope, async (): Promise<void> => {
            const store = this.#requireStore();
            if (!store.update) {
                return;
            }
            const updated = await this.#readStore(
                'update',
                () => store.update!(scope, id, { text }),
                false,
            );
            // Правка — текущий ввод, если история её сохранила: LLM-коннектор
            // не должен добавлять тот же текст в контекст второй раз.
            if (updated) {
                this.#incomingRecorded.add(controller);
            }
        });
    }

    /**
     * Стадия `afterSave`: ответ бота и ожидание записи.
     * @param context Контекст хука
     * @returns Промис, если включено ожидание записи
     */
    #afterSave(context: IAfterSaveContext): void | Promise<void> {
        if (this.#closed) {
            return;
        }
        const controller = context.controller;
        const scope = this.#scopes.get(controller);
        if (!scope) {
            return;
        }
        // Ответ доставлен, если turn не завершился ошибкой и не выставлены
        // sendFailed/skipAutoReply. `skipped` — middleware сформировал ответ
        // без handler'а: текст ушёл пользователю и должен быть в истории.
        const delivered =
            context.outcome !== 'error' &&
            controller.platformOptions.sendFailed !== true &&
            controller.skipAutoReply !== true;
        if (this.#options.outgoing && delivered) {
            const text = this.#normalizeText(controller.text);
            if (text) {
                const sentMessageId = controller.platformOptions.sentMessageId;
                const at = this.#nextAt();
                const message = this.#makeMessage(
                    'out',
                    scope,
                    'assistant',
                    text,
                    at,
                    sentMessageId ?? null,
                    controller.eventType,
                );
                void this.#schedule(scope, async (): Promise<void> => {
                    await this.#appendAndTrim(scope, [message]);
                });
            }
        }
        return this.#options.awaitWrites ? this.#awaitScope(scope) : undefined;
    }

    /**
     * Ставит действие в очередь разговора и возвращает его завершение.
     *
     * Очередь гарантирует порядок записей одного разговора; ошибка store
     * логируется и не прерывает следующие записи. Число незавершённых записей
     * ограничено `maxPendingWrites` — при перегрузке запись отбрасывается
     * с ошибкой в журнале (не чаще раза в минуту), память не растёт.
     *
     * @param scope Область истории
     * @param action Действие записи
     * @returns Промис завершения действия (всегда выполняется)
     */
    #schedule(
        scope: IHistoryScope,
        action: () => void | Promise<void>,
        throwOnError: boolean = false,
    ): Promise<void> {
        if (this.#pending >= this.#options.maxPendingWrites) {
            const message = 'очередь записи переполнена, запись пропущена';
            this.#logFailure(message, undefined);
            return throwOnError ? Promise.reject(new Error(message)) : Promise.resolve();
        }
        this.#pending++;
        let platform = this.#chains.get(scope.platform);
        if (!platform) {
            platform = new Map();
            this.#chains.set(scope.platform, platform);
        }
        const previous = platform.get(scope.conversationKey);
        const run = (): void | Promise<void> => {
            try {
                return action();
            } catch (error) {
                return Promise.reject(error);
            }
        };
        const state: { promise: Promise<void> | null } = { promise: null };
        const start = previous ? previous.then(run) : Promise.resolve().then(run);
        let failure: { error: unknown } | null = null;
        const handled = start.catch((error: unknown) => {
            if (throwOnError) {
                failure = { error };
            } else {
                this.#logFailure('не удалось записать историю', error);
            }
        });
        const next = handled.finally(() => {
            this.#pending--;
            const current = this.#chains.get(scope.platform);
            if (current?.get(scope.conversationKey) === state.promise) {
                current.delete(scope.conversationKey);
                if (current.size === 0) {
                    this.#chains.delete(scope.platform);
                }
            }
        });
        state.promise = next;
        platform.set(scope.conversationKey, next);
        if (!throwOnError) {
            return next;
        }
        return next.then(() => {
            if (failure !== null) {
                throw failure.error;
            }
        });
    }

    /**
     * Ждёт завершения записей разговора.
     * @param scope Область истории
     */
    async #awaitScope(scope: IHistoryScope): Promise<void> {
        const chain = this.#chains.get(scope.platform)?.get(scope.conversationKey);
        if (chain) {
            await chain;
        }
    }

    /**
     * Добавляет сообщения и применяет retention по расписанию.
     * @param scope Область
     * @param messages Сообщения
     * @returns `true`, если сообщения записаны в store
     */
    async #appendAndTrim(
        scope: IHistoryScope,
        messages: readonly IHistoryMessage[],
        strict: boolean = false,
    ): Promise<boolean> {
        const store = this.#requireStore();
        const appended = await this.#runStore(
            'append',
            () => store.append(scope, messages),
            strict,
        );
        if (!appended) {
            return false;
        }
        if (this.#shouldTrim(scope)) {
            const policy: IHistoryTrimPolicy = {
                maxMessages: this.#options.maxMessages,
                maxAgeMs: this.#options.maxAgeMs,
            };
            await this.#runStore('trim', () => store.trim(scope, policy), strict);
        }
        return true;
    }

    /**
     * Считает записи разговора; кольцо ограничивает число счётчиков за O(1).
     * Новый или вытесненный разговор очищается сразу, чтобы сброс не откладывал retention.
     * @param scope Область
     * @returns `true`, если пора применять политику хранения
     */
    #shouldTrim(scope: IHistoryScope): boolean {
        if (this.#options.maxMessages <= 0 && this.#options.maxAgeMs <= 0) {
            return false;
        }
        if (this.#options.trimEvery <= 1) {
            return true;
        }
        let platform = this.#trimCounters.get(scope.platform);
        const count = platform?.get(scope.conversationKey);
        if (count !== undefined) {
            const next = count + 1;
            const trim = next >= this.#options.trimEvery;
            platform!.set(scope.conversationKey, trim ? 0 : next);
            return trim;
        }

        const entry = { platform: scope.platform, conversationKey: scope.conversationKey };
        if (this.#trimScopes.length >= this.#options.maxConversations) {
            const oldest = this.#trimScopes[this.#trimCursor]!;
            const oldPlatform = this.#trimCounters.get(oldest.platform)!;
            oldPlatform.delete(oldest.conversationKey);
            if (oldPlatform.size === 0) {
                this.#trimCounters.delete(oldest.platform);
            }
            this.#trimScopes[this.#trimCursor] = entry;
            this.#trimCursor = (this.#trimCursor + 1) % this.#trimScopes.length;
        } else {
            this.#trimScopes.push(entry);
        }
        platform = this.#trimCounters.get(scope.platform);
        if (!platform) {
            platform = new Map();
            this.#trimCounters.set(scope.platform, platform);
        }
        platform.set(scope.conversationKey, 0);
        return true;
    }

    /**
     * Выполняет операцию store, которая не возвращает значение.
     * @param label Название операции для лога
     * @param operation Операция
     * @returns `true` при успехе
     */
    async #runStore(
        label: string,
        operation: () => void | Promise<void>,
        strict: boolean = false,
    ): Promise<boolean> {
        let pending: Promise<void>;
        try {
            const result = operation();
            pending = isPromise(result) ? (result as Promise<void>) : Promise.resolve();
        } catch (error) {
            this.#logFailure(`${label}: store бросил исключение`, error);
            if (strict) {
                throw error;
            }
            return false;
        }
        if (strict) {
            await this.#awaitStoreStrict(pending, label);
            return true;
        }
        return this.#withTimeout(pending, label);
    }

    /**
     * Строго дожидается операции store: ошибка и таймаут пробрасываются.
     * @param pending Операция
     * @param label Название для лога
     */
    #awaitStoreStrict(pending: Promise<void>, label: string): Promise<void> {
        const timeout = this.#options.storeTimeoutMs;
        const onError = (error: unknown): void => {
            this.#logFailure(`${label}: ошибка store`, error);
        };
        if (timeout <= 0) {
            return pending.catch((error: unknown) => {
                onError(error);
                throw error;
            });
        }
        return new Promise<void>((resolve, reject) => {
            let settled = false;
            const timer = setTimeout(() => {
                if (settled) {
                    return;
                }
                settled = true;
                const error = new Error(`${label}: store не ответил за ${timeout} мс`);
                this.#logFailure(error.message, undefined);
                reject(error);
            }, timeout);
            // Без unref(): таймаут — причина ожидания ответа store в скрипте.
            pending.then(
                () => {
                    if (settled) {
                        return;
                    }
                    settled = true;
                    clearTimeout(timer);
                    resolve();
                },
                (error: unknown) => {
                    if (settled) {
                        return;
                    }
                    settled = true;
                    clearTimeout(timer);
                    onError(error);
                    reject(error);
                },
            );
        });
    }

    /**
     * Выполняет операцию store, которая возвращает значение.
     * @param label Название операции для лога
     * @param operation Операция
     * @param fallback Значение при ошибке/таймауте
     * @returns Результат операции или `fallback`
     */
    async #readStore<T>(
        label: 'list' | 'update' | 'delete',
        operation: () => T | Promise<T>,
        fallback: T,
    ): Promise<T> {
        let pending: Promise<T>;
        try {
            const result = operation();
            pending = isPromise(result) ? (result as Promise<T>) : Promise.resolve(result);
        } catch (error) {
            this.#logFailure(`${label}: store бросил исключение`, error);
            return fallback;
        }
        const timeout = this.#options.storeTimeoutMs;
        if (timeout <= 0) {
            return pending.catch((error: unknown) => {
                this.#logFailure(`${label}: ошибка store`, error);
                return fallback;
            });
        }
        return new Promise<T>((resolve) => {
            let settled = false;
            const finish = (value: T): void => {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(timer);
                if (cancel) {
                    this.#cancelTimedReads.delete(cancel);
                }
                resolve(value);
            };
            // Дедлайн LLM может завершить ход раньше чтения истории. При закрытии
            // снимаем таймеры чтения, не прерывая запись или удаление данных.
            const cancel = label === 'list' ? (): void => finish(fallback) : null;
            const timer = setTimeout(() => {
                finish(fallback);
                this.#logFailure(`${label}: store не ответил за ${timeout} мс`, undefined);
            }, timeout);
            if (cancel) {
                this.#cancelTimedReads.add(cancel);
            }
            pending.then(finish, (error: unknown) => {
                if (!settled) {
                    finish(fallback);
                    this.#logFailure(`${label}: ошибка store`, error);
                }
            });
        });
    }

    /**
     * Ограничивает ожидание операции store.
     * @param pending Операция
     * @param label Название для лога
     * @returns `true` при успехе
     */
    #withTimeout(pending: Promise<void>, label: string): Promise<boolean> {
        const timeout = this.#options.storeTimeoutMs;
        if (timeout <= 0) {
            return pending.then(
                () => true,
                (error: unknown) => {
                    this.#logFailure(`${label}: ошибка store`, error);
                    return false;
                },
            );
        }
        return new Promise<boolean>((resolve) => {
            let settled = false;
            const timer = setTimeout(() => {
                if (settled) {
                    return;
                }
                settled = true;
                this.#logFailure(`${label}: store не ответил за ${timeout} мс`, undefined);
                resolve(false);
            }, timeout);
            // Без unref(): таймаут — причина ожидания ответа store в скрипте.
            pending.then(
                () => {
                    if (settled) {
                        return;
                    }
                    settled = true;
                    clearTimeout(timer);
                    resolve(true);
                },
                (error: unknown) => {
                    if (settled) {
                        return;
                    }
                    settled = true;
                    clearTimeout(timer);
                    this.#logFailure(`${label}: ошибка store`, error);
                    resolve(false);
                },
            );
        });
    }

    /**
     * Логирует сбой хранилища, ограничивая поток сообщений.
     * @param message Причина
     * @param error Исключение
     */
    #logFailure(message: string, error: unknown): void {
        const now = Date.now();
        if (now - this.#failureLoggedAt < FAILURE_LOG_INTERVAL_MS) {
            this.#failureSuppressed++;
            return;
        }
        const suppressed = this.#failureSuppressed;
        this.#failureLoggedAt = now;
        this.#failureSuppressed = 0;
        const suffix = suppressed > 0 ? ` (подавлено аналогичных: ${suppressed})` : '';
        const appContext = this.#appContext;
        if (!appContext) {
            return;
        }
        const text = `MessageHistory: ${message}${suffix}.`;
        try {
            if (error === undefined) {
                appContext.logError(text);
            } else {
                appContext.logError(text, { error });
            }
        } catch {
            // Сбой логгера не должен менять результат запроса.
        }
    }

    /** @inheritdoc */
    scope(controller: BotController): IHistoryScope {
        return this.#scopeFromController(controller);
    }

    /** @inheritdoc */
    hasCurrentIncoming(controller: BotController): boolean {
        return this.#incomingRecorded.has(controller);
    }

    /** @inheritdoc */
    async append(target: THistoryTarget, message: IHistoryAppend): Promise<void> {
        const scope = this.#resolveTarget(target);
        const text = this.#normalizeText(message.text);
        if (!text) {
            return;
        }
        const entry: IHistoryMessage = {
            id: this.#makeId(
                message.role === 'assistant' ? 'out' : 'in',
                scope,
                message.platformMessageId ?? null,
            ),
            role: message.role,
            text,
            at: this.#acceptAt(message.at),
            ...(message.platformMessageId !== undefined
                ? { platformMessageId: message.platformMessageId }
                : {}),
            ...(message.eventType ? { eventType: message.eventType } : {}),
            ...(message.meta ? { meta: message.meta } : {}),
        };
        await this.#schedule(
            scope,
            async (): Promise<void> => {
                await this.#appendAndTrim(scope, [entry], true);
            },
            true,
        );
    }

    /** @inheritdoc */
    async list(target: THistoryTarget, options: IHistoryListOptions = {}): Promise<IHistoryPage> {
        const scope = this.#resolveTarget(target);
        await this.#awaitScope(scope);
        const store = this.#requireStore();
        // Retention по возрасту не ждёт trim: «замолчавший» разговор иначе
        // отдавал бы просроченные сообщения, пока счётчик trimEvery не дойдёт
        // до срабатывания. minAt переносит фильтр в пагинацию store: иначе
        // пустая страница получала бы hasMore и курсор на просроченную запись.
        const maxAgeMs = this.#options.maxAgeMs;
        const cutoff = maxAgeMs > 0 ? Date.now() - maxAgeMs : undefined;
        const minAt =
            cutoff === undefined ? options.minAt : Math.max(options.minAt ?? cutoff, cutoff);
        const storeOptions = minAt === undefined ? options : { ...options, minAt };
        const page = await this.#readStore(
            'list',
            () => store.list(scope, storeOptions),
            EMPTY_PAGE,
        );
        if (minAt === undefined) {
            return page;
        }
        // Страховка для сторонних store, игнорирующих minAt: граница соблюдается и без их поддержки.
        const messages = page.messages.filter((message) => message.at >= minAt);
        return messages.length === page.messages.length
            ? page
            : { messages, hasMore: page.hasMore, nextBefore: page.nextBefore };
    }

    /** @inheritdoc */
    async latest(target: THistoryTarget, limit = 20): Promise<readonly IHistoryMessage[]> {
        const page = await this.list(target, { limit });
        return page.messages;
    }

    /** @inheritdoc */
    async update(target: THistoryTarget, id: string, patch: IHistoryPatch): Promise<boolean> {
        const scope = this.#resolveTarget(target);
        await this.#awaitScope(scope);
        const store = this.#requireStore();
        if (!store.update) {
            return false;
        }
        // Лимит текста — правило истории, а не конкретной записи: ручной update
        // иначе обходил maxTextChars и пускал в хранилище строку любого размера.
        const normalized: IHistoryPatch =
            patch.text === undefined ? patch : { ...patch, text: this.#normalizeText(patch.text) };
        const result = await this.#readStore(
            'update',
            () => store.update!(scope, id, normalized),
            false,
        );
        return result === true;
    }

    /** @inheritdoc */
    async remove(target: THistoryTarget, id: string): Promise<boolean> {
        const scope = this.#resolveTarget(target);
        await this.#awaitScope(scope);
        const store = this.#requireStore();
        if (!store.delete) {
            return false;
        }
        const result = await this.#readStore('delete', () => store.delete!(scope, id), false);
        return result === true;
    }

    /** @inheritdoc */
    async clear(target: THistoryTarget): Promise<void> {
        const scope = this.#resolveTarget(target);
        await this.#awaitScope(scope);
        const store = this.#requireStore();
        if (!store.clear) {
            return;
        }
        await this.#runStore('clear', () => store.clear!(scope));
    }

    /** @inheritdoc */
    async flush(): Promise<void> {
        // Снимок на входе: ждём записи, поставленные до вызова. Цикл «до пустого»
        // под живым трафиком не завершился бы — новые записи продлевали бы его.
        const pending: Promise<void>[] = [];
        for (const platform of this.#chains.values()) {
            pending.push(...platform.values());
        }
        await Promise.allSettled(pending);
    }

    /** @inheritdoc */
    async close(): Promise<void> {
        if (this.#closed) {
            return;
        }
        await this.#drain();
        this.#closed = true;
        for (const cancel of this.#cancelTimedReads) {
            cancel();
        }
        this.#trimCounters.clear();
        this.#trimScopes.length = 0;
        this.#trimCursor = 0;
        const store = this.#store;
        this.#store = null;
        if (store?.close) {
            await this.#runStore('close', () => store.close!());
        }
    }

    /**
     * Дожидается записей очереди до пустого состояния. Используется закрытием:
     * Bot.close сначала дренирует активные turn'ы и только затем разрушает
     * плагины, поэтому новые записи во время drain не появляются. Публичный
     * {@link flush} намеренно ограничен снимком и под трафиком конечен.
     */
    async #drain(): Promise<void> {
        while (this.#pending > 0) {
            const pending: Promise<void>[] = [];
            for (const platform of this.#chains.values()) {
                pending.push(...platform.values());
            }
            if (pending.length === 0) {
                return;
            }
            await Promise.allSettled(pending);
        }
    }
}

/**
 * Создаёт плагин истории сообщений.
 *
 * @example
 * ```ts
 * import { Bot } from 'umbot';
 * import { createMessageHistory } from 'umbot/extPlugins';
 *
 * const bot = new Bot();
 * const history = createMessageHistory({ maxMessages: 100 });
 * bot.use(history.plugin);
 *
 * bot.addCommand('history', ['история'], async (_, ctx) => {
 *     const page = await history.list(ctx, { limit: 10 });
 *     ctx.text = page.messages.map((message) => message.text).join('\n');
 * });
 * ```
 *
 * @param options Настройки хранения и записи
 * @returns История: плагин и ручной API
 *
 * @group Дополнительные плагины
 */
export function createMessageHistory(options: IMessageHistoryOptions = {}): IMessageHistory {
    return new MessageHistory(options);
}
