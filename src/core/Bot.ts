import type { IErrorReport, ISafeDiagnosticEvent, ISlowReport } from './utils/diagnostics/types';
import type { Diagnostics, TraceHost } from './utils/diagnostics/Diagnostics';
import { IAppConfig, IAppParam, TAppType, EMetric, TAppMode } from './interfaces/IAppContext';
import {
    IAddFormOptions,
    IAckEarly,
    IBroadcastOptions,
    IBroadcastResult,
    IButtonAction,
    IMenu,
    IMenuOptions,
    IMessageDestination,
    IMessageRef,
    IPlatformAdapter,
    IPlugin,
    IPluginFn,
    IPollingOptions,
    ISendMessage,
    ISendToOptions,
    ITurnConcurrency,
    TActionData,
    TBotAuth,
    TBotContent,
    TBotResponseCb,
    TCommandGroupMode,
    TFormContext,
    TPlugin,
    TRunResult,
    TTurnConcurrencyMode,
} from './interfaces/IBot';

import {
    ICommandParam,
    TSlots,
    TCommandResolver,
    IStepParam,
    IEventParam,
} from './utils/CommandReg';
import { isEventType, type TEventType } from './events';
import { MemorySessionStorage } from './utils/MemorySessionStorage';
import type { ICoordinationProviders, ITurnQueue } from './interfaces/ICoordination';
import {
    USER_QUEUE_MAX_DEPTH,
    USER_QUEUE_MAX_WAIT,
    UserQueues,
    type IUserQueueEntry,
} from './utils/UserQueues';
import { TurnQueueContext } from './utils/TurnQueueContext';
import { PollingRunner } from './utils/PollingRunner';
import { BotBadRequestError } from './utils/errors';
import { formatSessionKey } from './utils/sessionKey';
import { WebhookServer } from './utils/WebhookServer';
import { PendingOperations } from './utils/PendingOperations';
import {
    WebhookDelivery,
    type IWebhookEventOptions,
    type IWebhookEventResult,
} from './utils/WebhookDelivery';
import {
    DEFAULT_SHUTDOWN_TIMEOUT_MS,
    MAX_SHUTDOWN_TIMEOUT_MS,
    ShutdownSignals,
} from './utils/ShutdownSignals';
import { FormWizard } from './utils/FormWizard';
import { MenuFactory } from './utils/menu';
import { ActionFactory } from './utils/actions';
import { OutboundSender } from './utils/outbound';
import { StreamingReply, type IStreamingReplyOptions } from './utils/StreamingReply';
import { clampTimerMs } from './utils/promise';
import { escapeLogText } from './utils/logText';
import type { IncomingMessage, ServerResponse, Server } from 'node:http';
import type { BotController, IControllerApi, IPlatformData, IUserData } from '../controller';
import { AppContext, T_AUTO } from './AppContext';
import {
    HELP_INTENT_NAME,
    HELP_INTENT_SLOTS,
    MAX_USER_COMMAND_LENGTH,
    WELCOME_INTENT_NAME,
    WELCOME_INTENT_SLOTS,
} from './constants';
import { UsersData } from '../models/UsersData';
import { ILogger } from './interfaces/ILogger';
import { isPromise } from '../utils/isPromise';
import { keysCount } from '../utils/standard/util';
import {
    JSON_SOURCE_INTEGER,
    restoreJsonInteger,
    type IJsonSourceInteger,
} from '../utils/standard/jsonSourceInteger';
import { TurnHooks, TurnHookRun } from './utils/TurnHooks';
import type { ITurnHooks } from './interfaces/ITurnHooks';
import type { INlu } from '../components/nlu/interfaces/INlu';
import { NluContext } from './utils/NluContext';
import type { TBeforeCommandCb } from './interfaces/ICommandGuard';

export type { IWebhookEventOptions, IWebhookEventResult } from './utils/WebhookDelivery';
export { MAX_USER_COMMAND_LENGTH };

const DEFAULT_HELP_INTENT_NAME = HELP_INTENT_NAME;
const DEFAULT_HELP_INTENT_SLOTS = HELP_INTENT_SLOTS;
const DEFAULT_WELCOME_INTENT_NAME = WELCOME_INTENT_NAME;
const DEFAULT_WELCOME_INTENT_SLOTS = WELCOME_INTENT_SLOTS;
// Ошибка NLU-провайдера при массовых запросах повторяется каждый turn:
// после первой записи в лог сообщаем о ней не чаще раза в минуту.
const NLU_FAILURE_LOG_INTERVAL_MS = 60_000;

/** Пробрасывает исходный отказ после уведомления хуков. */
function throwAfter(
    notification: Promise<void> | null | undefined,
    error: unknown,
): never | Promise<never> {
    if (notification) {
        return notification.then(() => {
            throw error;
        });
    }
    throw error;
}

/**
 * Тип для класса контроллера приложения
 */
export type TBotControllerClass<
    TUserData extends IUserData = IUserData,
    TPlatformState extends IPlatformData = IPlatformData,
> = new (appContext: AppContext) => BotController<TUserData, TPlatformState>;

/**
 * Страховка принудительного выхода после graceful shutdown, мс: если event loop
 * продолжают держать чужие дескрипторы, процесс завершится принудительно.
 */
const GRACEFUL_FORCE_EXIT_TIMEOUT = 5000;

/**
 * Поверхностная копия данных memory-сессии для выдачи запросу. Снимает гонку
 * параллельных запросов одного пользователя по собственным ключам (счётчики,
 * шаги форм) — основной класс состояния. Вложенные объекты остаются общими:
 * глубокая копия (structuredClone) стоит 1,5–2,5 мкс и удвоила бы стоимость
 * запроса на memory-сессии, где весь запрос — те же 1–2 мкс.
 * @param data Сохранённые данные сессии
 * @returns Копия данных
 */
function cloneSessionData(data: object): object {
    return { ...data };
}

/**
 * Функция для обработки следующего шага в цепочке промежуточных функций
 */
export type MiddlewareNext = () => Promise<void>;
/**
 * Функция промежуточной обработки
 */
export type MiddlewareFn = (ctx: BotController, next: MiddlewareNext) => void | Promise<void>;

/**
 * Готовый промис для `next()` в конце цепочки middleware: контракт требует промис,
 * а общий экземпляр экономит по аллокации на каждый запрос.
 */
const MIDDLEWARE_CHAIN_END: Promise<void> = Promise.resolve();

/** Результат цепочки middleware при исключении: выделяется только на ошибке. */
interface IMiddlewareFailure {
    readonly error: unknown;
}

/** Ошибка middleware из результата цепочки; на успешном пути не выделяет объект. */
function middlewareFailureOf(result: boolean | IMiddlewareFailure): IMiddlewareFailure | null {
    return typeof result === 'boolean' ? null : result;
}

/** Проверенная конфигурация turnConcurrency (см. `Bot.#resolveTurnConcurrency`). */
interface TResolvedTurnConcurrency {
    /** Значение конфигурации, из которого получены значения: с новым значением пересчитываются */
    source: unknown;
    /** Режим конкурентности */
    mode: TTurnConcurrencyMode;
    /** Предел ожидания в режиме `'wait'`, мс */
    maxWait: number;
    /** Потолок глубины очереди в режиме `'serial'` */
    maxQueue: number;
}

/** Допустимые режимы очереди разговоров. */
const TURN_CONCURRENCY_MODES = new Set<string>(['wait', 'serial', 'drop', 'latest']);

/** Значение из конфигурации для текста предупреждения (BigInt и символы не бросают). */
function describedConfigValue(value: unknown): string {
    return typeof value === 'string' ? JSON.stringify(value) : String(value);
}

/** Конфигурация конкуренции — объект; строку или число из JS/JSON-конфига читать нельзя. */
function isTurnConcurrencyConfig(value: unknown): value is ITurnConcurrency {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Режим очереди из конфигурации: неизвестное значение заменяется `wait`,
 * а причина попадает в список проблем для одного предупреждения.
 */
function resolveConcurrencyMode(configured: unknown, problems: string[]): TTurnConcurrencyMode {
    if (typeof configured === 'string' && TURN_CONCURRENCY_MODES.has(configured)) {
        return configured as TTurnConcurrencyMode;
    }
    problems.push(`mode: ${describedConfigValue(configured)}`);
    return 'wait';
}

/** Числовой предел из конфигурации: непригодное значение заменяется стандартным. */
function resolveConcurrencyLimit(
    configured: number | undefined,
    fallback: number,
    name: string,
    problems: string[],
    isValid: (value: number) => boolean,
): number {
    if (configured === undefined) {
        return fallback;
    }
    if (isValid(configured)) {
        return configured;
    }
    problems.push(`${name}: ${describedConfigValue(configured)}`);
    return fallback;
}

/** Повторная регистрация даже того же адаптера создаёт другое подключение. */
class TurnUsersData extends UsersData {
    readonly database = this._appContext.database;
}

/**
 * Storage-состояние запроса (см. `Bot.#initRequestState`).
 */
interface IRequestState {
    /** Данные хранятся в локальном хранилище платформы */
    isLocalStorage: boolean;
    /** Пользователь новый; `null` — БД не ответила, сохранять ответ нельзя */
    isNewUser: boolean | null;
    /** Хранилище сессии в памяти процесса; `null` — сессия в памяти не используется */
    memoryStore: MemorySessionStorage<IUserData> | null;
    /**
     * Ключ в хранилище сессии — ключ разговорной сессии: `userId` в личном
     * диалоге, `userId_chatId[_threadId]` в группе/треде.
     */
    memoryKey: string | null;
}

// Без БД и memory-сессии состояние содержит только постоянные признаки.
const LOCAL_STATE: Readonly<IRequestState> = Object.freeze({
    isLocalStorage: true,
    isNewUser: true,
    memoryStore: null,
    memoryKey: null,
});
const NO_STORAGE: Readonly<IRequestState> = Object.freeze({
    ...LOCAL_STATE,
    isLocalStorage: false,
});

/**
 * Обрезает текст команды до потолка легитимных сообщений до NLU и матчинга
 * команд: без этого напрямую сконфигурированный вебхук без подписи проталкивал
 * бы в регулярки строки до 2 МБ, где даже «безобидная» квадратичная регулярка
 * блокирует event loop на минуты. originalUserCommand не трогаем: бизнес-логика
 * сохраняет доступ к полному тексту.
 * @param botController Контроллер запроса
 */
function truncateUserCommand(botController: BotController): void {
    const command = botController.userCommand;
    if (command && command.length > MAX_USER_COMMAND_LENGTH) {
        botController.userCommand = command.slice(0, MAX_USER_COMMAND_LENGTH);
    }
}

/**
 * Тип для кастомного обработчика определения платформы.
 *
 * Позволяет разработчику взять на себя определение типа платформы для входящего запроса.
 * Обработчик выполняется **до** встроенного автоопределения через адаптеры.
 *
 * @param query - Тело запроса (обычно объект, может быть строкой, если запрос не распарсен).
 * @param headers - HTTP-заголовки запроса (если доступны).
 * @param detect - Функция, вызывающая стандартный механизм определения платформы
 *                 (перебор зарегистрированных адаптеров). Принимает те же параметры,
 *                 что и резолвер, и возвращает имя платформы или `null`.
 * @returns Имя платформы (строка) или `null`, если платформа не определена.
 *
 * @example
 * ```ts
 * bot.setPlatformResolver((query, headers, detect) => {
 *   // Сначала пробуем стандартное определение
 *   const platform = detect?.(query, headers) ?? null;
 *   if (platform === 'telegram' && headers?.['x-force-vk']) {
 *     return 'vk';
 *   }
 *   return platform;
 * });
 * ```
 */
export type TPlatformResolver = (
    query: unknown,
    headers?: Record<string, unknown>,
    detect?: (uBody: unknown, headers?: Record<string, unknown>) => TAppType | null,
) => TAppType | null;

/**
 * Мультиплатформенный фреймворк для голосовых навыков и чат-ботов: один контроллер
 * и один набор команд работают на всех подключённых платформах.
 *
 * `Bot` управляет жизненным циклом приложения: регистрирует адаптеры через
 * {@link Bot.use}, принимает запросы ({@link Bot.start}, {@link Bot.webhookHandle},
 * {@link Bot.webhookEvent}, {@link Bot.startPolling}), ищет команды и шаги,
 * пропускает запрос через middleware, загружает и сохраняет `userData` и возвращает
 * ответ платформе. Преобразование запроса и ответа выполняют адаптеры: вы пишете
 * бизнес-логику против `BotController`, а не против API конкретной платформы.
 * Хранение `userData` настраивается DB-адаптером (MongoDB, файлы), локальным
 * хранилищем платформы или сессией в памяти процесса.
 *
 * Минимальный запуск:
 * ```ts
 * import { Bot } from 'umbot';
 * import { botPlatforms } from 'umbot/plugins';
 *
 * const bot = new Bot();
 * bot.setAppConfig({ env: './.env' }); // токены платформ из .env
 * bot.use(botPlatforms);
 * bot.addCommand('help', ['помощь'], (_, ctx) => {
 *     ctx.text = 'Я на связи.';
 * });
 * bot.start();
 * ```
 *
 * Параметры типа позволяют описать `userData` и состояние платформы без `as any`:
 * ```ts
 * import { Bot, type IUserData, type IPlatformData } from 'umbot';
 *
 * interface MyUserData extends IUserData { name?: string }
 * interface MyPlatformState extends IPlatformData { cartCount?: number }
 *
 * const bot = new Bot<MyUserData, MyPlatformState>();
 * bot.addCommand('view', ['профиль'], (_, ctx) => {
 *     ctx.userData.name = 'Bob';
 *     ctx.state!.cartCount = 5;
 * });
 * ```
 *
 * См. также {@link BotController}, {@link Bot.addCommand}, {@link Bot.addStep},
 * {@link Bot.addForm}, {@link Bot.defineAction} и {@link Bot.defineMenu}.
 *
 * @template TUserData - Тип пользовательских данных, по умолчанию {@link IUserData}.
 * @template TPlatformState - Тип данных в локальном хранилище платформы, по умолчанию {@link IPlatformData}.
 * @see BotController
 * @see Bot.setAppConfig
 *
 * @group Основное
 */
export class Bot<
    TUserData extends IUserData = IUserData,
    TPlatformState extends IPlatformData = IPlatformData,
> {
    /**
     * Встроенный HTTP-сервер вебхуков; `null` — `start()` ни разу не вызывался.
     * Создаётся лениво: serverless-бот не платит аллокацией за сервер.
     */
    #webhookServer: WebhookServer | null = null;

    #_shutdownSignals?: ShutdownSignals;

    /**
     * Подписки на SIGTERM/SIGINT для graceful shutdown (общие для сервера и polling).
     */
    get #shutdownSignals(): ShutdownSignals {
        if (!this.#_shutdownSignals) {
            this.#_shutdownSignals = new ShutdownSignals(() => {
                this.#gracefulShutdown().catch(() => {
                    process.stderr.write('[umbot] Ошибка при завершении работы бота.\n');
                });
            });
        }
        return this.#_shutdownSignals;
    }

    /**
     * Циклы long polling; `null` — polling ни разу не запускался.
     * Создаётся лениво: бот на вебхуках не платит аллокацией за polling.
     */
    #pollingRunner: PollingRunner | null = null;

    /**
     * Полученный запрос от пользователя.
     * Может быть JSON-строкой, текстом или null
     */
    protected _content: TBotContent = null;

    /**
     * Контекст приложения
     */
    readonly #appContext: AppContext;

    /**
     * кастомный обработчик для определения типа платформы.
     */
    #platformResolver: TPlatformResolver | null = null;

    /**
     * Контроллер с бизнес-логикой приложения.
     * Обрабатывает команды и формирует ответы
     * @see TBotControllerClass
     */
    #botControllerClass: TBotControllerClass<TUserData, TPlatformState>;

    /**
     * Тип платформы по умолчанию
     */
    #defaultAppType: TAppType | 'auto' = 'auto';

    #_formWizard?: FormWizard;
    /**
     * Движок многошаговых форм (addForm/startForm/removeForm).
     */
    get #formWizard(): FormWizard {
        if (!this.#_formWizard) {
            this.#_formWizard = new FormWizard(this.#appContext, {
                addStep: (name, cb): void => void this.addStep(name, cb),
                removeStep: (name): void => void this.removeStep(name),
            });
        }
        return this.#_formWizard;
    }

    #_actionFactory?: ActionFactory;
    /**
     * Фабрика действий кнопок с данными (defineAction).
     */
    get #actionFactory(): ActionFactory {
        if (!this.#_actionFactory) {
            this.#_actionFactory = new ActionFactory(this.#appContext, {
                addAction: (name, cb): void => void this.addAction(name, cb),
            });
        }
        return this.#_actionFactory;
    }
    #_menuFactory?: MenuFactory;
    /**
     * Фабрика меню из экранов (defineMenu).
     */
    get #menuFactory(): MenuFactory {
        if (!this.#_menuFactory) {
            this.#_menuFactory = new MenuFactory(this.#appContext, {
                addAction: (name, cb): void => void this.addAction(name, cb),
                addStep: (name, cb): void => void this.addStep(name, cb),
            });
        }
        return this.#_menuFactory;
    }

    #_outboundSender?: OutboundSender;
    /**
     * Проактивные исходящие сообщения: отправка и рассылка (send/broadcast).
     */
    get #outboundSender(): OutboundSender {
        if (!this.#_outboundSender) {
            this.#_outboundSender = new OutboundSender(this.#appContext, {
                createController: (): BotController =>
                    new (this.#getBotController())(this.#appContext) as BotController,
            });
        }
        return this.#_outboundSender;
    }

    #globalMiddlewares: MiddlewareFn[] = [];
    #platformMiddlewares: Partial<Record<TAppType, MiddlewareFn[]>> = {};

    /**
     * Хуки вокруг turn. `null` — ни одного хука не зарегистрировано: горячий
     * путь платит только чтением поля и проверкой на `null`.
     */
    #turnHooks: TurnHooks | null = null;

    /**
     * Платформы, для которых уже выведено предупреждение о неподдерживаемом
     * локальном хранилище. Проверка выполняется в горячем пути каждого
     * запроса, поэтому предупреждение дедуплицируется — один раз на платформу
     * за жизнь процесса.
     */
    readonly #warnedNoLocalStoragePlatforms = new Set<TAppType>();

    /**
     * Платформы, для которых уже предупреждали о `null` из `getLocalStorage()`
     * при включённом isLocalStorage. Предупреждение дедуплицируется — один раз
     * на платформу за жизнь процесса.
     */
    readonly #warnedNullLocalStorage = new Set<string>();

    /**
     * Платформы, для которых уже предупреждали об использовании шагов/форм
     * без настроенной персистентности — один раз на платформу за жизнь процесса.
     */
    readonly #warnedNoStatePersistence = new Set<TAppType>();

    /**
     * Платформы, для которых уже выведено предупреждение о запрошенном
     * `platformOptions.ephemeral` без capability `sendEphemeral` у адаптера —
     * один раз на платформу за жизнь процесса.
     */
    readonly #warnedNoEphemeralPlatforms = new Set<TAppType>();

    /**
     * Платформы, для которых уже предупреждали о запросах без идентификатора
     * пользователя — один раз на платформу за экземпляр бота.
     */
    readonly #warnedEmptySessionKey = new Set<TAppType>();

    /** Проверенная конфигурация turnConcurrency; пересчитывается для нового значения конфигурации. */
    #turnConcurrency: TResolvedTurnConcurrency | null = null;

    /**
     * Когда последний раз писали в лог ошибку асинхронного NLU. Ограничивает
     * поток сообщений, когда внешний провайдер недоступен.
     */
    #nluFailureLoggedAt = Number.NEGATIVE_INFINITY;
    /** Сколько ошибок NLU подавлено с момента последней записи в лог. */
    #nluFailureSuppressed = 0;

    /**
     * Сессии userData в памяти процесса — по одному хранилищу на платформу:
     * `isLocalStorage: true`, платформа без локального хранилища, DB-адаптер
     * не подключён. Создаются лениво — конфигурации с БД или localStorage
     * платформы за них не платят. Вложенность (платформа → ключ разговорной
     * сессии), а не склеенный ключ `platform:sessionKey`: склейка на каждом запросе
     * строила бы ConsString, и V8 считал бы её хэш через runtime.
     */
    readonly #memorySessions = new Map<TAppType, MemorySessionStorage<IUserData>>();

    #plugins: (IPlugin | ((bot: Bot) => void | Promise<void>))[] = [];

    /**
     * Промисы запущенных `destroy()` плагинов: `close()` дожидается их через
     * `allSettled`, чтобы transport успел закрыть соединения до завершения.
     * Записи удаляются после завершения — набор не растёт при повторных `clearUse`.
     */
    readonly #pendingDestroys = new Set<Promise<void>>();

    /**
     * Очередь запросов разговоров: запросы одного ключа сессии выполняются
     * по очереди — иначе параллельные апдейты читают один и тот же userData,
     * и сохраняется только последний. По умолчанию — in-memory `UserQueues`,
     * заменяется через {@link Bot.setCoordination}.
     */
    readonly #defaultTurnQueue = new UserQueues();
    #turnQueue: ITurnQueue = this.#defaultTurnQueue;

    /**
     * Фабрики API-фасада по адаптеру: одна на адаптер, а не новое замыкание
     * на каждый запрос.
     */
    readonly #apiFactories = new WeakMap<
        IPlatformAdapter,
        (controller: BotController) => IControllerApi | null
    >();
    /** Фабрика-заглушка для платформ без createApi: сбрасывает фасад предыдущего запроса. */
    readonly #noApiFactory = (): IControllerApi | null => null;

    /**
     * Обработка доставок по HTTP и через серверлесс-вход.
     */
    readonly #webhooks: WebhookDelivery;

    /**
     * После первого обращения к очереди её провайдер закрепляется за ботом.
     */
    #turnQueueUsed = false;

    /** Доставки с БД, для которых повтор после ответа дублирует побочные эффекты. */
    readonly #dbWebhooks = new WeakSet<BotController<TUserData, TPlatformState>>();
    readonly #operations = new PendingOperations();
    #closePromise: Promise<void> | null = null;
    #signalShutdownActive = false;

    /**
     * Получение корректного контроллера
     * @param botController — Класс контроллера (если не передан, используется BaseBotController)
     */
    #getBotController(
        botController?: TBotControllerClass<TUserData, TPlatformState>,
    ): TBotControllerClass<TUserData, TPlatformState> {
        if (botController) {
            return botController;
        }
        // require вместо статического импорта: BaseBotController живёт в
        // controller, который импортирует core обратно — статический импорт
        // дал бы цикл загрузки модулей.
        const { BaseBotController } = require('../controller') as typeof import('../controller');
        return BaseBotController<TUserData, TPlatformState>;
    }

    /**
     * Подключает API-фасад платформы к контроллеру (`controller.api`).
     *
     * Фасад знает сам адаптер — метод `createApi(controller)` контракта
     * `IPlatformAdapter`: ядро остаётся платформо-независимым и не резолвит
     * модули плагинов. Голосовые платформы и адаптеры без переопределённого
     * `createApi` оставляют `controller.api === null` (базовая реализация
     * возвращает null). Сам фасад создаётся при первом обращении к `ctx.api` —
     * на запросах без API-вызовов объект не аллоцируется.
     */
    #initApiFacade(
        botController: BotController<TUserData, TPlatformState>,
        platformClass: IPlatformAdapter,
    ): void {
        if (platformClass.createApi) {
            let factory = this.#apiFactories.get(platformClass);
            if (factory === undefined) {
                // Обёртка нужна, чтобы не потерять this адаптера при передаче
                // метода как фабрики в контроллер.
                factory = (controller): IControllerApi | null =>
                    platformClass.createApi!(controller);
                this.#apiFactories.set(platformClass, factory);
            }
            botController.setApiFactory(factory);
        } else {
            // Платформа без createApi не должна получить фасад предыдущего запроса.
            botController.setApiFactory(this.#noApiFactory);
        }
    }

    /**
     * Создает новый экземпляр приложения
     *
     * @param {TAppType} [type] - Тип платформы (по умолчанию автоопределение)
     * @param {TBotControllerClass} [botController] - Контроллер с логикой
     *
     * @example
     * ```ts
     * import { Bot, BotController } from 'umbot';
     * import { T_ALISA, T_TELEGRAM, T_VK } from 'umbot/plugins';
     *
     * // Ваш контроллер с бизнес-логикой
     * class MyController extends BotController {
     *     public action(): void {}
     * }
     *
     * // Создание навыка для Алисы
     * const alisaBot = new Bot(T_ALISA, MyController);
     *
     * // Создание бота для Telegram
     * const telegramBot = new Bot(T_TELEGRAM, MyController);
     *
     * // Создание бота для VK
     * const vkBot = new Bot(T_VK, MyController);
     *
     * // Создание приложения по умолчанию
     * const defaultBot = new Bot();
     * ```
     */
    constructor(type?: TAppType, botController?: TBotControllerClass<TUserData, TPlatformState>) {
        this.#botControllerClass = this.#getBotController(botController);
        this.#appContext = new AppContext();
        this.#webhooks = new WebhookDelivery(
            this.#appContext,
            this.#operations,
            (query, headers) => this.#getAppType(query, headers),
            (appType, content, auth, clientIp, onAckEarly, host) =>
                this.#runRequest(
                    appType,
                    content,
                    auth,
                    clientIp,
                    onAckEarly,
                    host,
                    undefined,
                    true,
                ),
        );
        this.#defaultAppType = type || T_AUTO;
    }

    /**
     * Жёстко задаёт платформу для всех запросов приложения.
     *
     * По умолчанию — `'auto'`: платформа определяется по полям запроса.
     * Явное значение отключает автоопределение: все запросы пойдут в адаптер этой
     * платформы, остальные адаптеры перестанут выбираться. Используйте, если
     * приложение обслуживает одну платформу; её адаптер должен быть подключён,
     * иначе `run()` завершится ошибкой определения платформы.
     *
     * @param {TAppType | 'auto'} appType Тип платформы или `'auto'` для автоматического
     *   определения
     *
     * @example
     * ```ts
     * import { Bot } from 'umbot';
     * import { AlisaAdapter } from 'umbot/plugins';
     *
     * const bot = new Bot();
     * bot.use(new AlisaAdapter());
     * bot.appType = 'alisa'; // все запросы обрабатываются адаптером Алисы
     * ```
     */
    public set appType(appType: TAppType | 'auto') {
        this.#defaultAppType = appType;
    }

    /**
     * Возвращает установленный тип приложения.
     * @returns {string} Текущий тип платформы
     *
     * @example
     * ```ts
     * const bot = new Bot('alisa');
     * bot.appType; // -> 'alisa'
     * ```
     */
    public get appType(): string {
        return this.#defaultAppType;
    }

    /**
     * Режим группировки регулярных выражений.
     *
     * - `auto` — включить группировку после 300 команд с RegExp. Если начало реплики
     *   однозначно выбирает участника группы, проверяется только его слот.
     * - `no-group` — не группировать: каждая RegExp проверяется отдельно.
     *   Используйте, если группировка заметно замедляет обработку.
     * - `group` — группировать совместимые шаблоны с первой команды. Сначала проверьте производительность:
     *   на части шаблонов группа может работать медленнее.
     * Шаблоны с обратными ссылками проверяются отдельно, чтобы сохранить нумерацию захватов.
     *
     * @param {TCommandGroupMode} mode Режим работы с регулярными выражениями
     * @returns {this} Текущий экземпляр Bot для цепочки вызовов
     *
     * @example
     * ```ts
     * bot.setCommandGroupMode('no-group'); // отключить группировку регулярных выражений
     * ```
     */
    public setCommandGroupMode(mode: TCommandGroupMode): this {
        this.#appContext.command.setCommandGroupMode(mode);
        return this;
    }

    /**
     * Устанавливает кастомный обработчик для определения типа платформы.
     *
     * По умолчанию фреймворк определяет платформу автоматически, перебирая зарегистрированные адаптеры
     * и вызывая их метод `isPlatformOnQuery`. Этот метод позволяет переопределить логику определения,
     * что полезно в следующих случаях:
     * - Нужно добавить поддержку кастомной платформы, не создавая адаптер.
     * - Требуется изменить стандартное поведение для конкретного набора запросов
     *   (например, по заголовкам или по содержимому запроса).
     * - Необходимо выполнить какую-то логику до того, как запрос попадёт в адаптер.
     *
     * **Важно:** резолвер выполняется **до** вызова `isPlatformOnQuery` любого адаптера.
     * Если резолвер возвращает строку (имя платформы), фреймворк использует это значение
     * и не выполняет стандартное автоопределение. Если возвращает `null`, то запускается
     * стандартный перебор адаптеров.
     *
     * В резолвер передаётся опциональная функция `detect`, которая вызывает встроенное
     * автоопределение. Это позволяет, например, получить результат стандартного определения
     * и затем скорректировать его.
     *
     * @param resolver - Функция, принимающая запрос, заголовки и опционально `detect`.
     *                   Должна вернуть имя платформы (строка) или `null`.
     * @returns Тот же экземпляр приложения для цепочечных вызовов.
     *
     * @example
     * // Простейший резолвер, который для всех запросов использует платформу 'alisa'
     * bot.setPlatformResolver(() => 'alisa');
     *
     * @example
     * // Резолвер, который вызывает стандартное определение и при необходимости
     * // заменяет результат для конкретного заголовка.
     * bot.setPlatformResolver((query, headers, detect) => {
     *   const platform = detect?.(query, headers) ?? null;
     *   if (platform === 'telegram' && headers?.['x-force-vk']) {
     *     return 'vk';
     *   }
     *   return platform;
     * });
     *
     * @example
     * // Полное переопределение: обработка запросов от собственного сервиса.
     * bot.setPlatformResolver((query) => {
     *   if (typeof query === 'object' && query?.source === 'my_service') {
     *     return 'my_platform';
     *   }
     *   return null;
     * });
     *
     * @remarks
     * - Резолвер выполняется синхронно. Если нужна асинхронная логика — выполните её до вызова резолвера.
     * - Внутри резолвера можно модифицировать `query` или `headers`, если нужно повлиять
     *   на дальнейшую обработку (например, добавить недостающие поля).
     * - Если резолвер возвращает имя платформы, для которой нет зарегистрированного
     *   адаптера, фреймворк выбросит ошибку. Убедитесь, что нужный адаптер подключен.
     */
    public setPlatformResolver(resolver: TPlatformResolver): this {
        this.#platformResolver = resolver;
        return this;
    }

    /**
     * Заменяет встроенное логирование своим.
     *
     * `null` не отключает логирование: кастомный логгер снимается, и снова работает
     * встроенный (консоль и файлы в `logs/`). Методы `error`/`warn`/`metric` получают
     * секреты уже замаскированными; маскировку можно отключить только явно
     * (`maskSecrets: false`). Метод `log` маскировку не выполняет — не передавайте
     * в него токены и пароли.
     *
     * @param {ILogger | null} logger Экземпляр логгера или `null`, чтобы вернуться
     *   ко встроенному логированию
     * @returns {this} Текущий экземпляр Bot для цепочки вызовов
     *
     * @example
     * ```ts
     * import { Bot, type ILogger } from 'umbot';
     *
     * const bot = new Bot();
     * const logger: ILogger = {
     *     error: (msg, meta) => console.error(msg, meta),
     *     warn: (msg, meta) => console.warn(msg, meta),
     * };
     * bot.setLogger(logger);
     * ```
     */
    public setLogger(logger: ILogger | null): this {
        this.#appContext.setLogger(logger);
        return this;
    }

    /**
     * Регистрирует команду — обработчик, срабатывающий при совпадении входящего текста с одним из шаблонов.
     *
     * Поиск команд оптимизирован:
     * 1. Сначала проверяется точное совпадение
     * 2. Если точного совпадения нет — выполняется последовательный перебор в порядке регистрации
     *
     * Первая совпавшая команда выполняется.
     *
     * @param {string} commandName - Уникальное имя команды (например, `'greeting'`). Используется для логирования и отладки.
     * @param {TSlots} slots - Массив шаблонов для сопоставления:
     *   - Если элемент — строка → ищется как подстрока (`text.includes(...)`).
     *     Для обычной команды сравнение идёт с `userCommand` в нижнем регистре: слот с заглавными буквами
     *     не сработает — при регистрации выводится предупреждение.
     *   - Если элемент — RegExp → проверяется как регулярное выражение (`.test(text)`).
     *   - При `isPattern = true` строка или объединение нескольких слотов использует флаги `ium`.
     *     Одиночный RegExp сохраняет свои флаги без состояния поиска.
     *   - Без `isPattern` готовые RegExp с разными флагами проверяются отдельно.
     * @param {ICommandParam['cb']} cb - Обработчик команды. Принимает:
     *   - `text` — нормализованный текст пользователя (`userCommand`: нижний регистр, обрезка;
     *     исходный текст доступен в `controller.originalUserCommand`);
     *   - `controller` — экземпляр `BotController` для формирования ответа (кнопки, текст, шаги, данные и т.д.);
     *
     *   Непустая строка из обычного или асинхронного обработчика становится текстом ответа.
     *   При другом результате используются значения, заданные через контроллер.
     * @param {boolean} isPattern - Если `true`, все строки преобразуются в регулярные выражения.
     *                   Используйте с осторожностью: возможен ReDoS. Все RegExp проверяются на уязвимости.
     *
     * @example
     * Простая текстовая команда:
     * ```ts
     * bot.addCommand(
     *   'greeting',
     *   ['привет', 'здравствуй'],
     *   (cmd, ctrl) => {
     *     ctrl.text = 'Здравствуйте!';
     *   }
     * );
     * ```
     *
     * @example
     * Команда с регулярными выражениями:
     * ```ts
     * // Обработка чисел от 0 до 999
     * bot.addCommand(
     *   'number',
     *   ['\\b(\\d{0,3})\\b'],
     *   (cmd, ctrl) => {
     *     ctrl.text = `Вы ввели число: ${cmd}`;
     *   },
     *   true  // включаем поддержку регулярных выражений
     * );
     * ```
     *
     * @example
     * Команда с доступом к состоянию:
     * ```ts
     * bot.addCommand(
     *   'stats',
     *   ['статистика'],
     *   async (cmd, ctrl) => {
     *       // Доступ к пользовательским данным
     *       const visits = ctrl.userData?.visits || 0;
     *       ctrl.text = `Вы использовали приложение ${visits} раз`;
     *
     *       // Доступ к кнопкам и другим UI элементам
     *       ctrl.buttons
     *         .addBtn('Сбросить статистику')
     *         .addBtn('Закрыть');
     *   }
     * );
     * ```
     *
     * @example
     * // Асинхронная команда (работа с API):
     * ```ts
     * bot.addCommand('weather', ['погода'], async (text, controller) => {
     *   const weather = await fetch('https://api.example.com/weather?city=Москва');
     *   controller.text = `Погода: ${await weather.text()}`;
     * });
     * ```
     *
     * @example
     * // Fallback: срабатывает, если ни одна команда не подошла:
     * ```ts
     * bot.addCommand('*', [], (text, controller) => {
     *   controller.text = `Извините, я не понял "${text}". Скажите "помощь" для списка команд.`;
     * });
     * ```
     *
     * @remarks
     * Поиск команд оптимизирован:
     * 1. Сначала проверяется точное совпадение
     * 2. Если точного совпадения нет — выполняется последовательный перебор
     *
     * При регистрации более 300 команд с регулярными выражениями
     * фреймворк автоматически объединяет их в группы для повышения производительности.
     *
     * При isPattern=true используются регулярные выражения JavaScript
     * В callback доступен весь функционал BotController
     * Можно использовать async функции в callback
     */
    public addCommand<TBotController extends BotController = BotController>(
        commandName: string,
        slots: TSlots,
        cb: ICommandParam<TBotController>['cb'],
        isPattern: boolean = false,
    ): this {
        let correctSlots = slots;
        if (slots.length === 0) {
            switch (commandName) {
                case DEFAULT_WELCOME_INTENT_NAME:
                    correctSlots = DEFAULT_WELCOME_INTENT_SLOTS;
                    break;
                case DEFAULT_HELP_INTENT_NAME:
                    correctSlots = DEFAULT_HELP_INTENT_SLOTS;
                    break;
            }
        }
        this.#appContext.command.addCommand(commandName, correctSlots, cb, isPattern);
        return this;
    }

    /**
     * Удаляет зарегистрированную команду по имени
     * @param commandName - Имя команды
     * @returns {this} Текущий экземпляр Bot для цепочки вызовов
     *
     * @example
     * ```ts
     * bot.removeCommand('greeting'); // команда больше не срабатывает
     * ```
     */
    public removeCommand(commandName: string): this {
        this.#appContext.command.removeCommand(commandName);
        return this;
    }

    /**
     * Удаляет **все** зарегистрированные команды
     *
     * > Это **глобальная операция**: все сценарии станут недоступны.
     * > Используйте с осторожностью (например, при перезагрузке логики приложения).
     *
     * @returns {this} Текущий экземпляр Bot для цепочки вызовов
     */
    public clearCommands(): this {
        this.#appContext.command.clearCommands();
        return this;
    }

    /**
     * Регистрирует обработчик события платформы (фото, голосовое, нажатие кнопки и др.).
     *
     * Это декларативный роутинг по типу апдейта — аналог `bot.on(':photo')` в
     * Telegram-фреймворках, но для всех подключённых платформ сразу. Адаптер
     * определяет тип события и записывает его в `controller.eventType`; обработчики
     * вызываются **до** поиска шагов и команд.
     *
     * @remarks
     * **Какие события бывают** (см. `TEventType`): `'message'`, `'photo'`, `'voice'`,
     * `'video'`, `'document'`, `'location'`, `'contact'`, `'sticker'`, `'callback'`,
     * `'inline'`, `'message_edited'`, `'channel_post'`, `'start'`, `'subscribed'`,
     * `'unsubscribed'`, `'auth'`, `'rating'`.
     *
     * **Платформа сама определяет, какие события возможны**: у Алисы нет фото,
     * у VK нет inline-режима. Обработчик просто не вызовется там, где событие
     * физически невозможно — это корректное поведение для мультиплатформенного бота.
     *
     * **Событие `'message'`** — обычный текстовый ввод. Обработчик на него перехватывает
     * все текстовые запросы; возвращайте `false`, чтобы передать запрос обычному
     * конвейеру (шаги → команды → интенты → fallback).
     *
     * @param eventType Универсальный тип события
     * @param cb Обработчик. Получает `BotController`. Может:
     *   - заполнить `ctx.text`/`ctx.buttons` — обработка завершится (событие перехвачено);
     *   - вернуть строку — она станет текстом ответа;
     *   - вернуть `false` — «событие не моё», конвейер продолжится штатно;
     *   - быть `async` — фреймворк дожидается результата.
     * @returns {this} Текущий экземпляр Bot для цепочки вызовов
     *
     * @example
     * ```ts
     * // Фото от пользователя — без ручного разбора requestObject
     * bot.addEvent('photo', (ctx) => {
     *     ctx.text = 'Отличное фото!';
     * });
     *
     * // Нажатие inline-кнопки (payload в ctx.payload)
     * bot.addEvent('callback', (ctx) => {
     *     ctx.text = `Вы нажали: ${String(ctx.payload)}`;
     * });
     *
     * // Групповой «фильтр»: перехватываем сообщение, но отдаём его командам
     * bot.addEvent('message', (ctx) => {
     *     if (ctx.userEvents?.auth?.status) return false; // идём в обычный конвейер
     *     ctx.text = 'Перехвачено!';
     * });
     * ```
     */
    public addEvent<TBotController extends BotController = BotController>(
        eventType: TEventType,
        cb: IEventParam<TBotController>['cb'],
    ): this {
        // Валидация имени события и поддержки подключёнными адаптерами.
        // Знание живёт у адаптеров (supportedEvents), а не в ядре: кастомная
        // платформа, унаследованная от BasePlatform, участвует в проверке
        // автоматически. События сторонних адаптеров ядро по имени не знает —
        // если хоть один подключённый адаптер объявил имя, ложного
        // предупреждения нет. Регистрация до подключения адаптеров валидна —
        // предупреждение выводится только когда ни один адаптер не поддерживает
        // событие; после подключения нужной платформы обработчик заработает.
        if (!isEventType(eventType) && !this.#isEventSupported(eventType)) {
            this.#appContext.logWarn(
                `Bot:addEvent(): событие "${eventType}" не из стандартного перечня и не объявлено ` +
                    `ни одним подключённым адаптером. Обработчик зарегистрирован, но не заработает, ` +
                    `пока адаптер не начнёт выставлять это событие в controller.eventType.`,
            );
        } else if (!this.#isEventSupported(eventType)) {
            this.#appContext.logWarn(
                `Bot:addEvent(): ни один подключённый адаптер не выставляет событие "${eventType}". ` +
                    `Обработчик зарегистрирован и сработает после подключения соответствующей платформы.`,
            );
        }
        this.#appContext.command.addEvent(eventType, cb);
        return this;
    }

    /**
     * Проверяет, поддерживает ли событие хотя бы один подключённый адаптер.
     *
     * Отсутствие поля `supportedEvents` (прямая реализация `IPlatformAdapter`
     * вместо наследования `BasePlatform`) приравнивается к `['message']` —
     * как задокументировано в интерфейсе: текстовый ввод возможен на любой
     * платформе.
     *
     * @param eventType Универсальный тип события
     * @returns true, если какой-то подключённый адаптер объявил событие в supportedEvents
     */
    #isEventSupported(eventType: TEventType): boolean {
        const platforms = this.#appContext.platforms;
        for (const name in platforms) {
            const platform = platforms[name];
            const supported = platform?.supportedEvents ?? ['message'];
            if (supported.includes(eventType)) {
                return true;
            }
        }
        return false;
    }

    /**
     * Удаляет все обработчики указанного события.
     *
     * @param eventType Тип события
     * @returns {this} Текущий экземпляр Bot для цепочки вызовов
     *
     * @example
     * ```ts
     * bot.removeEvent('photo'); // обработчики фото больше не вызываются
     * ```
     */
    public removeEvent(eventType: TEventType): this {
        this.#appContext.command.removeEvent(eventType);
        return this;
    }

    /**
     * Удаляет **все** зарегистрированные событийные обработчики.
     *
     * @returns {this} Текущий экземпляр Bot для цепочки вызовов
     *
     * @example
     * ```ts
     * bot.clearEvents(); // сбросить все событийные обработчики
     * ```
     */
    public clearEvents(): this {
        this.#appContext.command.clearEvents();
        return this;
    }

    /**
     * Регистрирует обработчик нажатия кнопки по её payload — аналог `bot.action()`
     * в популярных фреймворках.
     *
     * Действие — команда, которая срабатывает только на текст, **равный** имени действия
     * (без учёта регистра), а не на подстроку: сообщение «хочу buyer» действие `buy`
     * не вызовет. Payload кнопки задаётся третьим аргументом
     * `buttons.addBtn('Купить', '', 'buy')` или объектом `{ action: 'buy', ... }` /
     * `{ command: 'buy' }`. Разобранные данные кнопки — в `ctx.payload`; удобнее
     * описать действие через {@link defineAction}: оно собирает payload кнопки и отдаёт
     * обработчику уже разобранные данные.
     *
     * @remarks
     * Адаптеры Telegram, VK, MAX и Алисы нормализуют payload нажатой кнопки: строка
     * `'buy'`, `{"command":"buy"}` или `{"action":"buy"}` превращается в `userCommand = 'buy'`.
     * На голосовых платформах действие срабатывает и на произнесённое имя целиком.
     *
     * @param actionName Имя действия (должно совпадать с payload кнопки)
     * @param cb Обработчик. Получает `userCommand` (имя действия) и `BotController`.
     *   Поддерживает `async` и возврат строки-ответа, как `addCommand`.
     * @returns {this} Текущий экземпляр Bot для цепочки вызовов
     *
     * @example
     * ```ts
     * bot.addCommand('catalog', ['каталог'], (_, ctx) => {
     *     ctx.text = 'Выберите товар:';
     *     ctx.buttons.addBtn('iPhone', '', 'buy').addBtn('MacBook', '', 'buy');
     * });
     *
     * // Сработает при нажатии кнопки с payload 'buy' (Telegram/VK/MAX)
     * bot.addAction('buy', (_, ctx) => {
     *     ctx.text = 'Оформляем заказ...';
     * });
     * ```
     */
    public addAction<TBotController extends BotController = BotController>(
        actionName: string,
        cb: ICommandParam<TBotController>['cb'],
    ): this {
        this.#appContext.command.addCommand(
            actionName,
            [actionName.toLowerCase()],
            cb as ICommandParam['cb'],
            false,
            true,
        );
        return this;
    }

    /**
     * Описывает действие кнопки с данными — как `CallbackData` в aiogram. Возвращает объект,
     * который создаёт кнопки этого действия (payload `{ action: name, ...data }`) и регистрирует
     * обработчик нажатия: обработчик получает данные кнопки уже разобранными, без поля `action`.
     * Срабатывает так же, как {@link addAction}: на нажатие кнопки и на текст, равный имени.
     *
     * Данные хранятся в самой кнопке, поэтому держите их короткими: Telegram принимает payload
     * до 64 байт (предупреждение — при создании кнопки), VK — до 255 (при превышении VK-адаптер
     * предупреждает и пропускает кнопку при сериализации клавиатуры перед отправкой).
     *
     * Ключи `action` и `command` в данных зарезервированы для маршрутизации нажатия и
     * игнорируются (с предупреждением в лог): кнопка всегда ведёт на своё действие.
     *
     * @param actionName Имя действия
     * @returns Действие: `addBtn`, `payload`, `handle`
     *
     * @example
     * ```ts
     * const vote = bot.defineAction<{ option: number }>('vote');
     * vote.handle((data, ctx) => `Голос за вариант ${data.option} учтён`);
     *
     * bot.addCommand('poll', ['опрос'], (_, ctx) => {
     *     ctx.text = 'Какой вариант?';
     *     vote.addBtn(ctx.buttons, 'Первый', { option: 1 });
     *     vote.addBtn(ctx.buttons, 'Второй', { option: 2 });
     * });
     * ```
     */
    public defineAction<
        TData extends TActionData = TActionData,
        TBotController extends BotController = BotController,
    >(actionName: string): IButtonAction<TData, TBotController> {
        return this.#actionFactory.define<TData, TBotController>(actionName);
    }

    /**
     * Описывает меню из экранов: «Главная → Тарифы → Назад». У экрана текст, кнопки-переходы и
     * необязательный родитель — для него добавляется кнопка «Назад». `menu.show(ctx, экран)`
     * выводит экран в ответ.
     *
     * Переход работает двумя путями:
     * - нажатие кнопки — экран записан в payload кнопки, поэтому нажатие срабатывает на любой
     *   платформе и в любой момент, даже если пользователь между нажатиями писал другое;
     * - название кнопки текстом или голосом — его узнаёт шаг показанного экрана (`__menu_<имя>_<экран>`),
     *   и только среди кнопок этого экрана. Сравнение идёт с `userCommand`, из которого голосовые
     *   платформы убирают пунктуацию: заголовок «Да!» текстом не узнается, сработает только нажатие.
     *   Остальной текст уходит обычным командам.
     *
     * Состояние в `userData` меню не хранит: текущий экран — в `oldIntentName`, как у шагов.
     * Внутренние имена: действие `__menu_<имя>`, шаги `__menu_<имя>_<экран>`.
     *
     * @param menuName Имя меню (латиница, коротко: оно входит в payload кнопок)
     * @param options Экраны, экран по умолчанию, текст кнопки «Назад»
     * @returns Меню: `show(ctx, screen?)` и `payload(screen)`
     *
     * @example
     * ```ts
     * const menu = bot.defineMenu('main', {
     *     screens: {
     *         home: {
     *             text: 'Чем помочь?',
     *             buttons: [
     *                 { title: 'Тарифы', to: 'prices' },
     *                 { title: 'Сайт', url: 'https://example.com' },
     *             ],
     *         },
     *         prices: { text: 'Базовый — 0 ₽, Премиум — 299 ₽', parent: 'home' },
     *     },
     * });
     *
     * bot.addCommand('menu', ['меню', '/start'], (_, ctx) => menu.show(ctx));
     * ```
     */
    public defineMenu<TBotController extends BotController = BotController>(
        menuName: string,
        options: IMenuOptions<TBotController>,
    ): IMenu<TBotController> {
        return this.#menuFactory.define(menuName, options);
    }

    /**
     * Регистрирует обработчик для именованного шага диалога.
     *
     * Шаг — это часть **многошагового сценария** (например: "регистрация", "оформление заказа").
     * После вызова `ctx.thisIntentName = 'myStep'` в команде или другом шаге,
     * следующее сообщение пользователя будет обработано этим обработчиком.
     *
     * > Обработчик получает полный `BotController`, как и в командах:
     * > доступны `this.text`, `this.userData`, `this.buttons` и т.д.
     *
     * @param stepName — Уникальное имя шага (например, `'enter_email'`).
     * @param handler — Функция, вызываемая при получении сообщения в этом шаге.
     *                  Может вернуть `false`, чтобы пропустить шаг и передать управление командам,
     *                  или строку — она станет текстом ответа, как у `addCommand`.
     * @returns Текущий экземпляр `Bot` (для цепочки вызовов).
     *
     * @example
     * ```ts
     * bot.addCommand('start', ['начать'], (_, ctx) => {
     *      ctx.text = 'Готовы начать приключение?';
     *      ctx.buttons.addBtn('Да').addBtn('Нет');
     *      ctx.thisIntentName = 'confirm';
     * });
     * bot.addStep('confirm', (ctx) => {
     *   if (ctx.userCommand === 'да') {
     *     ctx.text = 'Отлично! Добро пожаловать.';
     *   } else {
     *     ctx.text = 'Извините, вход запрещён.';
     *     ctx.thisIntentName = 'goodbye'; // переходим к другому шагу
     *   }
     * });
     * ```
     * @example
     * ```ts
     * // Пример многошаговой формы
     * bot.addCommand('order', ['заказать'], (_, ctx) => {
     *     ctx.text = 'Введите ваше имя:';
     *     ctx.thisIntentName = 'step_name';
     * });
     *
     * bot.addStep('step_name', (ctx) => {
     *     ctx.userData.name = ctx.userCommand;
     *     ctx.text = `Приятно познакомиться, ${ctx.userData.name}! Теперь введите email:`;
     *     ctx.thisIntentName = 'step_email';
     * });
     *
     * bot.addStep('step_email', (ctx) => {
     *     ctx.userData.email = ctx.userCommand;
     *     ctx.text = `Заказ оформлен! Имя: ${ctx.userData.name}, Email: ${ctx.userData.email}`;
     *     ctx.thisIntentName = null; // сбрасываем шаг
     * });
     * ```
     */
    public addStep<TBotController extends BotController = BotController>(
        stepName: string,
        handler: IStepParam<TBotController>['cb'],
    ): this {
        this.#appContext.command.addStep(stepName, handler);
        return this;
    }

    /**
     * Регистрирует многошаговую форму (опросник) с автоматической последовательностью шагов.
     *
     * Под капотом создаётся цепочка `addStep` — по одному на каждое поле. Состояние формы
     * (частичные ответы) сохраняется в `ctx.userData.__formdata_<formName>`, контекст из
     * {@link startForm} — в `ctx.userData.__formctx_<formName>`, служебные история
     * переходов и счётчик попыток — в `ctx.userData.__formmeta_<formName>`; после
     * заполнения или отмены формы поля получают значение `null` (не удаляются: Алиса
     * очищает поле `user_state_update` только значением `null`).
     *
     * Запускайте форму через {@link startForm}: он задаёт первый вопрос (с кнопками вариантов)
     * и передаёт контекст. Ручной запуск `ctx.thisIntentName = '__form_<formName>_0'` тоже
     * работает, но первый вопрос тогда выводите сами.
     *
     * У поля есть варианты-кнопки (`options`), пропуск (`optional`), проверка (`validate`) и
     * преобразование ответа (`parse`); у формы — выход по чужой кнопке или команде (`escape`).
     *
     * @remarks
     * Метод использует зарезервированные префиксы:
     * - имена шагов — `__form_<formName>_<idx>`
     * - ключи `userData` — `__formdata_<formName>` (ответы), `__formctx_<formName>`
     *   (контекст) и `__formmeta_<formName>` (служебное состояние формы)
     *
     * Не создавайте свои команды, шаги или поля `userData` с такими префиксами: шаги
     * формы удаляются при `removeForm`, а её ключи в `userData` перезаписываются при
     * повторном запуске и очищаются значением `null` после завершения.
     *
     * @param formName — Уникальное имя формы. Используется как префикс для шагов
     *   и для ключа `__formdata_<formName>` в `userData`. Рекомендуется формат
     *   идентификатора `[a-zA-Z_$][\w$]*` (с точками для dotted-имён) — генератор
     *   шагов использует это имя в названиях `__form_*` (валидации в коде нет).
     * @param options — Настройки формы: поля, `onComplete`, `cancelText` и т.п.
     * @returns Текущий экземпляр `Bot` (для цепочки).
     *
     * @example
     * ```ts
     * bot.addForm<BotController, { name: string; guests: number; time?: string }>('booking', {
     *     escape: true, // кнопка «Меню» посреди формы выходит из неё
     *     fields: [
     *         { name: 'name', prompt: (ctx, context) => `Комната ${context.roomId}. Как вас зовут?` },
     *         {
     *             name: 'guests',
     *             prompt: 'Сколько гостей?',
     *             parse: (v) => (+v > 0 ? { value: +v } : { error: 'Нужно число больше нуля' }),
     *         },
     *         { name: 'time', prompt: 'Во сколько?', options: ['Утро', 'Вечер'], optional: true },
     *     ],
     *     onComplete: (ctx, answers, context) => {
     *         ctx.text = `${answers.name}, бронь в комнате ${context.roomId} на ${answers.guests} гостей.`;
     *     },
     * });
     *
     * bot.addCommand('book', ['забронировать'], (_, ctx) => {
     *     bot.startForm(ctx, 'booking', { roomId: 'K7M2QX' });
     * });
     * ```
     *
     * @see startForm
     * @see addStep
     */
    public addForm<
        TBotController extends BotController = BotController,
        TAnswers extends Record<string, unknown> = Record<string, string>,
    >(formName: string, options: IAddFormOptions<TBotController, TAnswers>): this {
        // Пользовательские дженерики приводим к базовым: FormWizard только хранит
        // настройки и вызывает колбеки, типами ответов управляет вызывающий код.
        this.#formWizard.add(
            formName,
            options as unknown as IAddFormOptions<BotController, Record<string, unknown>>,
        );
        return this;
    }

    /**
     * Запускает форму, зарегистрированную {@link addForm}: задаёт первый вопрос (с кнопками
     * вариантов и пропуска) и переводит пользователя на шаг первого поля. Ответы прошлой
     * незавершённой попытки этой формы сбрасываются.
     *
     * @param ctx Контроллер текущего запроса
     * @param formName Имя формы
     * @param context Данные для формы (например, id комнаты): доступны в `prompt(ctx, context)`
     *   и `onComplete(ctx, answers, context)`. Хранятся в `userData` до конца формы, поэтому
     *   должны сериализоваться в JSON. Служебные поля формы в этот объект не добавляются.
     * @returns `true`, если форма запущена; `false`, если форма не найдена или в ней нет полей
     *
     * @example
     * ```ts
     * bot.addAction('join', (_, ctx) => {
     *     bot.startForm(ctx, 'join', { roomId: String(ctx.payload) });
     * });
     * ```
     */
    public startForm<TBotController extends BotController = BotController>(
        ctx: TBotController,
        formName: string,
        context: TFormContext = {},
    ): boolean {
        return this.#formWizard.start(ctx, formName, context);
    }

    /**
     * Удаляет зарегистрированную многошаговую форму по имени.
     *
     * После удаления форма больше не будет обрабатываться, даже если она активна у пользователя.
     * (Рекомендуется завершать активные сценарии через `ctx.thisIntentName = null` перед удалением.)
     *
     * Шаги формы именуются `__form_<formName>_<число>`, поэтому удаляются только шаги
     * именно этой формы: форма `user` не задевает шаги формы `user_2`.
     *
     * @param {string} formName — Имя формы для удаления.
     * @returns {this} Текущий экземпляр `Bot`.
     *
     * @example
     * ```ts
     * bot.removeForm('registration');
     * ```
     */
    public removeForm(formName: string): this {
        this.#formWizard.remove(formName);
        return this;
    }

    /**
     * Удаляет зарегистрированный шаг по имени.
     *
     * После удаления шаг больше не будет обрабатываться, даже если активен у пользователя.
     * (Рекомендуется завершать активные сценарии через `ctx.thisIntentName = null` перед удалением.)
     *
     * @param {string} stepName — Имя шага для удаления.
     * @returns {this} Текущий экземпляр `Bot`.
     *
     * @example
     * ```ts
     * bot.removeStep('confirm_order');
     * ```
     */
    public removeStep(stepName: string): this {
        this.#appContext.command.removeStep(stepName);
        return this;
    }

    /**
     * Удаляет **все** зарегистрированные шаги и вместе с ними — реестр форм (`addForm`):
     * форма живёт на шагах, и `startForm` после очистки честно вернёт `false`, а не задаст
     * вопрос, на который некому ответить.
     *
     * > Это **глобальная операция**: все сценарии станут недоступны.
     * > Используйте с осторожностью (например, при перезагрузке логики приложения).
     *
     * @returns {this} Текущий экземпляр `Bot`.
     *
     * @example
     * ```ts
     * bot.clearSteps();
     * ```
     */
    public clearSteps(): this {
        this.#appContext.command.clearSteps();
        this.#formWizard.clear();
        return this;
    }

    /**
     * Удаляет **все** зарегистрированные платформы, плагины и middleware службы.
     * Для каждого плагина запускается `destroy()` (у объектных — метод, у функциональных —
     * возвращённая при подключении функция очистки). Метод не ждёт завершения `destroy()`:
     * запущенные промисы дожидается {@link Bot.close}. Ошибка `destroy()` логируется,
     * но не прерывает очистку остальных плагинов.
     *
     * Подключение снятого адаптера не активирует его повторно. Закрытия БД дожидается `bot.close()`.
     * > Это **глобальная операция**: все адаптеры, middleware и хуки `onTurn` станут недоступны.
     * > Команды и шаги при этом **не удаляются** — для их очистки используйте `clearCommands()` / `clearSteps()`.
     *
     * @returns {this} Текущий экземпляр `Bot`.
     *
     * @example
     * ```ts
     * bot.clearUse();
     * ```
     */
    public clearUse(): this {
        this.#appContext.databaseLifecycle.detach();
        this.#clearPlugins();
        return this;
    }

    /** При штатной остановке плагины завершают фоновые записи до отключения БД. */
    #clearPlugins(): void {
        this.#appContext.platforms = {};
        this.#globalMiddlewares = [];
        this.#platformMiddlewares = {};
        this.#turnHooks = null;
        this.#appContext.clearCommandGuards();
        this.#appContext.plugins = {};
        const plugins = this.#plugins;
        this.#plugins = [];
        for (const plugin of plugins) {
            this.#startPluginDestroy(plugin);
        }
    }

    /**
     * Запускает `destroy()` плагина и регистрирует его промис для ожидания в `close()`.
     * Каждый промис получает собственный обработчик отклонения — ошибка логируется,
     * а `allSettled` в `close()` не порождает unhandled rejection. Синхронный бросок
     * `destroy()` обрабатывается так же: ошибка одного плагина не отменяет очистку остальных.
     */
    #startPluginDestroy(plugin: IPlugin | ((bot: Bot) => void | Promise<void>)): void {
        let result: void | Promise<void>;
        try {
            result = typeof plugin === 'function' ? plugin(this) : plugin.destroy?.(this);
        } catch (e) {
            this.#appContext.logError(
                `Произошла ошибка при уничтожении адаптера! Текст ошибки: ${e instanceof Error ? e.message : String(e)}`,
                {
                    error: e,
                },
            );
            return;
        }
        if (!isPromise(result)) {
            return;
        }
        const tracked = result.catch((e: unknown) => {
            this.#appContext.logError(
                `Произошла ошибка при уничтожении адаптера! Текст ошибки: ${e instanceof Error ? e.message : String(e)}`,
                {
                    error: e,
                },
            );
        });
        this.#pendingDestroys.add(tracked);
        const forget = (): void => {
            this.#pendingDestroys.delete(tracked);
        };
        void tracked.then(forget, forget);
    }

    /**
     * Устанавливает режим работы приложения
     *
     * @param {'dev' | 'prod' | 'strict_prod'} appMode - Режим работы:
     * - 'dev': подробные логи, отладочная информация; ReDoS-проверка выполняется
     *   всегда — в dev/prod опасные выражения логируются (error без re2 / warn с re2),
     *   но не отклоняются
     * - 'prod': минимальные логи, производительность, НО небезопасные RegExp всё равно регистрируются
     * - 'strict_prod': строгая проверка безопасности — опасные слоты (RegExp с потенциальным ReDoS и
     *   некомпилируемые выражения) отбрасываются с ошибкой в лог; команда остаётся с безопасными
     *   слотами, а если безопасных не осталось — не регистрируется
     *
     * В продакшене используйте `'strict_prod'`: он отбрасывает слоты с ReDoS и пишет причину в лог.
     * Выражения проверяются в момент регистрации (addCommand, setPlatformParams), поэтому вызывайте
     * метод до регистрации команд и параметров: уже зарегистрированное повторно не проверяется.
     * Без вызова режим — `strict_prod` при `NODE_ENV=production`, иначе `dev`.
     * Режим 'prod' оставлен для обратной совместимости, но небезопасен.
     *
     * @returns {this} Текущий экземпляр Bot для цепочки вызовов
     *
     * @example
     * ```ts
     * // Для продакшена (обязательно!)
     * bot.setAppMode('strict_prod');
     *
     * // Для разработки
     * bot.setAppMode('dev');
     * ```
     */
    public setAppMode(appMode: TAppMode): this {
        if (appMode !== 'dev' && appMode !== 'prod' && appMode !== 'strict_prod') {
            throw new TypeError('Bot.setAppMode(): ожидается dev, prod или strict_prod.');
        }
        this.#appContext.appMode = appMode;
        this.#appContext.command.strictMode = appMode === 'strict_prod';
        return this;
    }

    /**
     * Позволяет заменить встроенный механизм сопоставления команд на **кастомный алгоритм поиска**.
     *
     *  По умолчанию `umbot` использует **оптимизированный поиск**:
     *  1. Сначала проверяется точное совпадение
     *  2. Если точного совпадения нет — выполняется последовательный перебор с поддержкой:
     *      - подстрок (`includes`),
     *      - простых регулярных выражений.
     *
     * Это обеспечивает **предсказуемость**, **простоту отладки** и **соответствие поведению большинства платформ**:
     * первая совпавшая команда (в порядке регистрации) — выигрывает.
     *
     * Однако при:
     * - количестве команд >1000,
     * - высокой нагрузке (>1000 RPS),
     * - необходимости в fuzzy-поиске или сложной маршрутизации,
     * вы можете подключить оптимизированный resolver.
     *
     * @param resolver - Функция вида `(userCommand: string, commands: Map<string, ICommandParam>) => string | null | Promise<string | null>`.
     *                    Должна вернуть имя команды или `null`, если совпадений нет.
     *
     * @example
     * ```ts
     * // Пример: кэширование частых запросов
     * const cache = new Map<string, string | null>();
     * bot.setCustomCommandResolver((text, commands) => {
     *   if (cache.has(text)) return cache.get(text)!;
     *
     *   for (const [name, cmd] of commands) {
     *     if (cmd.slots && cmd.slots.some(slot => typeof slot === 'string' && text.includes(slot))) {
     *       cache.set(text, name);
     *       return name;
     *     }
     *   }
     *   cache.set(text, null);
     *   return null;
     * });
     * ```
     *
     * @remarks
     * **Рекомендации при реализации resolver'а:**
     * - Сохраняйте **порядок регистрации команд**, если логика зависит от приоритета.
     * - Используйте **кэширование** для часто встречающихся фраз (но учитывайте потребление памяти).
     * - Для fuzzy-поиска — рассмотрите `fuse.js`, `natural` или trie-структуры.
     * - При работе с регулярными выражениями **обязательно проверяйте их на ReDoS**.
     * - Избегайте тяжёлых синхронных операций — они блокируют event loop.
     * @returns {this} Текущий экземпляр Bot для цепочки вызовов
     */
    public setCustomCommandResolver(resolver: TCommandResolver): this {
        this.#appContext.command.customCommandResolver = resolver;
        return this;
    }

    /**
     * Задаёт **инфраструктурную конфигурацию** приложения: подключение к БД, загрузку `.env`, и другие
     * настройки, связанные с окружением выполнения (а не с бизнес-логикой приложения).
     *
     * > **Безопасность:** никогда не храните секреты (пароли, токены, API-ключи) прямо в коде.
     * > Всегда используйте `.env`-файлы или переменные окружения.
     *
     * @param {Partial<IAppConfig>} config - Конфигурация приложения
     *
     * @example
     * ```ts
     * // Конфигурация с базой данных
     * bot.setAppConfig({
     *   db: {
     *     host: 'localhost',
     *     database: 'bot_db',
     *     user: 'user',
     *     pass: 'password'
     *   }
     * });
     * ```
     *
     * @remarks
     * Важно! Чувствительные данные рекомендуется сохранять в .env файл, передав путь к нему:
     * ```ts
     * bot.setAppConfig({
     *     env: './.env', // путь до файла
     * });
     * ```
     * @returns {this} Текущий экземпляр Bot для цепочки вызовов
     */
    public setAppConfig(config: Partial<IAppConfig>): this {
        if (config) {
            this.#appContext.setAppConfig(config);
        }
        return this;
    }

    /**
     * Заменяет координацию между инстансами: дедупликацию доставок и очередь
     * разговоров.
     *
     * По умолчанию обе реализации живут в памяти процесса. Для нескольких
     * реплик или serverless подключите внешние `IDeliveryDedup`/`ITurnQueue`
     * (Redis, БД, общий сервис). Готовые реализации — отдельные официальные
     * пакеты `umbot-redis-coordination` и `umbot-db-coordination`; здесь
     * только контракт и требования к провайдеру.
     *
     * Вызывайте до первого запроса: после начала работы провайдеры не меняются,
     * иначе потеряются ожидающие задачи и соединения. Аргумент целиком или
     * отдельное поле `null` возвращают встроенную in-memory реализацию.
     *
     * @param providers Провайдеры координации; `null` — вернуть обе встроенные
     *   реализации
     * @returns Текущий экземпляр Bot для цепочки вызовов
     * @throws {Error} Если запрос уже обрабатывался или начат `close()`
     *
     * @example
     * ```ts
     * import type { Bot, IDeliveryDedup, ITurnQueue } from 'umbot';
     *
     * declare const bot: Bot;
     * declare const deliveryDedup: IDeliveryDedup;
     * declare const turnQueue: ITurnQueue;
     *
     * bot.setCoordination({ deliveryDedup, turnQueue });
     * bot.setCoordination(null); // вернуться к встроенным in-memory реализациям
     * ```
     */
    public setCoordination(providers: ICoordinationProviders | null): this {
        if (this.#operations.closing || this.#turnQueueUsed || this.#webhooks.dedupUsed) {
            throw new Error(
                'Bot.setCoordination(): провайдеры задаются до первого запроса — ' +
                    'замена во время работы потеряет ожидающие задачи и соединения.',
            );
        }
        if (providers === null) {
            this.#webhooks.setDedup(null);
            this.#turnQueue = this.#defaultTurnQueue;
            return this;
        }
        if (providers.deliveryDedup !== undefined) {
            this.#webhooks.setDedup(providers.deliveryDedup);
        }
        if (providers.turnQueue !== undefined) {
            this.#turnQueue = providers.turnQueue ?? this.#defaultTurnQueue;
        }
        return this;
    }

    /**
     * Возвращает контекст приложения — объект для расширенной настройки фреймворка.
     *
     * Через него можно заменить HTTP-клиент (`httpClient`), получить подключённые
     * адаптеры (`platforms`), настроить логирование и метрики. Внутренние реестры
     * (`command`, `steps` и т.п.) меняйте только публичными методами
     * {@link Bot.addCommand}, {@link Bot.addStep} и {@link Bot.addForm}: прямая запись
     * обходит индексы поиска и проверку ReDoS.
     *
     * @returns {AppContext} Контекст приложения
     *
     * @example
     * ```ts
     * import { Bot } from 'umbot';
     *
     * const bot = new Bot();
     * const context = bot.getAppContext();
     *
     * // Свой тайм-аут клиента: входящий signal сохраняем, иначе отмена
     * // stopPolling()/close() не прервёт запрос.
     * context.httpClient = async (input, init) => {
     *     const timeout = AbortSignal.timeout(5000);
     *     const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
     *     return fetch(input, { ...init, signal });
     * };
     * ```
     */
    public getAppContext(): AppContext {
        return this.#appContext;
    }

    /**
     * Задаёт параметры, управляющие **логикой приложения** на всех платформах.
     *
     * Сюда входят:
     * - список интентов по умолчанию (`help`, `welcome` и др.),
     * - тексты ответов по умолчанию (`welcome_text`, `help_text`, `empty_text`),
     * - другие настройки, не зависящие от конкретной платформы
     *
     * @param {Partial<IAppParam>} params - Параметры платформы; недостающие поля остаются прежними
     *
     * @remarks
     * Переданный массив `intents` **заменяет** встроенные `welcome`/`help`: либо перечислите
     * их в своём списке, либо не передавайте `intents` вовсе.
     *
     * @example
     * ```ts
     * // Базовая настройка
     * bot.setPlatformParams({
     *   intents: [{
     *     name: 'help',
     *     slots: ['помощь', 'справка']
     *   }],
     *   welcome_text: 'Привет! Я ваш помощник.',
     *   help_text: 'Скажите "помощь", чтобы увидеть команды.',
     *   empty_text: 'Извините, я не понял.'
     * });
     * ```
     * @returns {this} Текущий экземпляр Bot для цепочки вызовов
     */
    public setPlatformParams(params: Partial<IAppParam>): this {
        if (params) {
            this.#appContext.setPlatformParams(params);
        }
        return this;
    }

    /**
     * Устанавливает контроллер, метод `action()` которого вызывается **после обработки каждого запроса** —
     * независимо от того, была ли распознана команда, активен ли шаг сценария, или обработан базовый интент.
     *
     * Метод `action()` получает флаги `isCommand` и `isStep`, чтобы вы могли:
     * - добавить общую логику (аналитика, логирование, трассировка);
     * - модифицировать ответ глобально (например, добавить рекламу, кнопку "Оценить");
     * - применить кросс-функциональные правила (rate limiting, мутации текста и т.д.);
     *
     * > **Рекомендация:** основную бизнес-логику размещайте в командах (`addCommand`) и шагах (`addStep`),
     * > а в `action()` — только **сквозную** логику, которую не хочется дублировать.
     *
     * Стандартные интенты `welcome`, `help` и fallback-команда обрабатываются фреймворком автоматически
     * (в `BotController`) — при замене контроллера они продолжат работать. Базовый `BaseBotController`
     * дополнительно подставляет `empty_text`, если ответ пуст.
     *
     * @param {TBotControllerClass<TUserData, TPlatformState>} fn - Класс контроллера, наследующий `BotController<TUserData, TPlatformState>`
     *
     * @example
     * ```ts
     * class MyController extends BotController {
     *   public action(intentName: string | null): void {
     *     switch (intentName) {
     *       case 'greeting':
     *         this.text = 'Привет!';
     *         break;
     *       case 'help':
     *         this.text = 'Чем могу помочь?';
     *         break;
     *     }
     *   }
     * }
     *
     * bot.initBotController(MyController);
     * ```
     *
     * @example
     * ```ts
     * // Добавление рекламы ко всем ответам
     * class MyController extends BotController {
     *   public action(
     *     intentName: string | null,
     *     isCommand: boolean = false,
     *     isStep: boolean = false
     *   ): void {
     *     // Добавим кнопку "Подписаться" везде, кроме шагов
     *     if (!isStep) {
     *       this.buttons.addBtn('Подписаться на рассылку', 'http://localhost');
     *     }
     *
     *     // Логирование
     *     console.log(`Обработано: ${isCommand ? 'команда' : isStep ? 'шаг' : 'интент'} – ${intentName}`);
     *   }
     * }
     *
     * bot.initBotController(MyController);
     * ```
     * @returns {this} Текущий экземпляр Bot для цепочки вызовов
     */
    public initBotController(fn: TBotControllerClass<TUserData, TPlatformState>): this {
        if (fn) {
            this.#botControllerClass = fn;
        }
        return this;
    }

    /**
     * Сохраняет содержимое запроса для следующего вызова {@link run} без явного `content`.
     *
     * Нужен для консольных тестов (BotTest) и сценариев, где payload платформы готовится
     * заранее. Явный второй аргумент `run()` приоритетнее сохранённого значения.
     * Строка должна быть валидным JSON платформы: обычный текст вроде `'Привет!'` разбор
     * не пройдёт, и `run()` завершится `BotBadRequestError`.
     *
     * @param content Содержимое запроса: JSON-строка или распарсенный объект
     *
     * @example
     * ```ts
     * import { Bot } from 'umbot';
     *
     * const bot = new Bot();
     * // Структура объекта должна совпадать с payload выбранной платформы.
     * const payload = {
     *   request: { command: 'привет', original_utterance: 'Привет, мир!' },
     *   session: { message_id: 1, user_id: 'u1' },
     *   version: '1.0',
     * };
     *
     * bot.setContent(payload);
     *
     * // Или исходная JSON-строка, как её присылает транспорт
     * bot.setContent(JSON.stringify(payload));
     * ```
     */
    public setContent(content: TBotContent): void {
        this._content = content;
    }

    /**
     * Очищает состояние пользователя
     */
    protected _clearState(botController: BotController): void {
        if (botController) {
            botController.clearStoreData();
        }
    }

    #defaultPlatformDetect(uBody: unknown, headers?: Record<string, unknown>): TAppType | null {
        if (this.#defaultAppType && this.#defaultAppType !== T_AUTO) {
            return this.#defaultAppType;
        }

        if (this.#appContext.platforms) {
            for (const platformName in this.#appContext.platforms) {
                const platform = this.#appContext.platforms[platformName];
                if (platform?.isPlatformOnQuery(uBody, headers)) {
                    return platform.platformName;
                }
            }
        }
        return null;
    }

    /**
     * Определяет тип приложения по заголовкам или телу запроса
     * @param uBody - Тело запроса
     * @param headers - Заголовки запроса
     */
    #getAppType(uBody: unknown, headers?: Record<string, unknown>): TAppType | null {
        if (this.#platformResolver) {
            const customType = this.#platformResolver(
                uBody,
                headers,
                this.#defaultPlatformDetect.bind(this, uBody, headers),
            );
            if (customType !== null) {
                return customType;
            }
        }
        return this.#defaultPlatformDetect(uBody, headers);
    }

    /**
     * Обогащает `controller.nlu` данными плагина.
     *
     * Синхронный провайдер применяется сразу, без создания промиса.
     * Асинхронный ожидается с пределом `nluTimeoutMs`; по таймауту отменяется
     * через `context.signal`. Ошибка или таймаут не меняют платформенный NLU
     * и не прерывают запрос: платформа получит обычный ответ.
     *
     * @param botController Контроллер запроса
     * @returns Промис, только если провайдер вернул Promise
     */
    #initNLU(botController: BotController<TUserData, TPlatformState>): void | Promise<void> {
        const plugin = this.#appContext.plugins.nlu;
        if (!plugin) {
            return;
        }
        const text = botController.userCommand || botController.originalUserCommand || '';
        const platformNlu = botController.nlu.getNluValue();
        const appType = botController.appType as string;
        const request = botController.requestObject;
        // Контекст один на запрос: `signal` создаётся лениво, а провайдеру,
        // которому отмена не нужна, `AbortController` не выделяется.
        const context = new NluContext();
        let result: INlu | Promise<INlu>;
        try {
            result =
                typeof plugin === 'function'
                    ? plugin(text, platformNlu, appType, request, context)
                    : plugin.getData(text, platformNlu, appType, request, context);
        } catch (error) {
            this.#reportNluFailure('error', error, 0);
            return;
        }
        if (!isPromise(result)) {
            // Синхронная ветка валидируется так же, как асинхронная: мусор вместо
            // INlu здесь ломал бы поиск команд на каждом запросе без объяснения.
            if (result === null || typeof result !== 'object') {
                this.#reportNluFailure('error', new Error('провайдер вернул не INlu'), 0);
                return;
            }
            botController.nlu.setNlu(result as INlu, true);
            return;
        }
        return this.#waitForNlu(botController, result as Promise<INlu>, context);
    }

    /**
     * Дожидается асинхронного NLU-провайдера с таймаутом.
     *
     * Промис всегда выполняется: ошибка и таймаут логируются, платформенный NLU
     * не меняется. Поздний ответ провайдера после таймаута игнорируется,
     * его промис получает обработчик отказа — unhandled rejection не возникает.
     *
     * @param botController Контроллер запроса
     * @param pending Промис провайдера
     * @param context Контекст вызова; по таймауту отменяет `signal`
     * @returns Промис завершения ожидания
     */
    #waitForNlu(
        botController: BotController<TUserData, TPlatformState>,
        pending: Promise<INlu>,
        context: NluContext,
    ): Promise<void> {
        const configured = this.#appContext.appConfig.nluTimeoutMs;
        // Infinity/NaN для setTimeout неоднозначны (Infinity превращается в 1 мс):
        // ненулевой предел — только конечное положительное число в пределах таймера Node.
        const timeoutMs =
            typeof configured === 'number' && Number.isFinite(configured) && configured > 0
                ? clampTimerMs(configured)
                : 0;
        // Ссылки на контроллер и контекст живут в изменяемом state: реакция на
        // pending навсегда зависшего провайдера не должна удерживать их в памяти.
        const state: {
            botController: BotController<TUserData, TPlatformState> | null;
            context: NluContext | null;
            timeoutMs: number;
            settled: boolean;
            timer: ReturnType<typeof setTimeout> | null;
        } = {
            botController,
            context,
            timeoutMs,
            settled: false,
            timer: null,
        };
        return new Promise<void>((resolve) => {
            const release = (): void => {
                state.botController = null;
                state.context = null;
                if (state.timer !== null) {
                    clearTimeout(state.timer);
                    state.timer = null;
                }
            };
            if (timeoutMs > 0) {
                state.timer = setTimeout(() => {
                    if (state.settled) {
                        return;
                    }
                    const contextToAbort = state.context;
                    const timeout = state.timeoutMs;
                    state.settled = true;
                    release();
                    try {
                        contextToAbort?.abort();
                        this.#reportNluFailure('timeout', undefined, timeout);
                    } finally {
                        // Turn обязан завершиться, даже если логгер или abort бросили:
                        // иначе ожидание NLU повиснет навсегда.
                        resolve();
                    }
                }, timeoutMs);
                state.timer.unref();
            }
            pending.then(
                (nlu) => {
                    if (state.settled) {
                        return;
                    }
                    const controller = state.botController;
                    const timeout = state.timeoutMs;
                    state.settled = true;
                    release();
                    try {
                        if (!controller) {
                            return;
                        }
                        if (nlu === null || typeof nlu !== 'object') {
                            this.#reportNluFailure(
                                'error',
                                new Error('провайдер вернул не INlu'),
                                timeout,
                            );
                            return;
                        }
                        controller.nlu.setNlu(nlu, true);
                    } catch (error) {
                        this.#reportNluFailure('error', error, timeout);
                    } finally {
                        resolve();
                    }
                },
                (error: unknown) => {
                    if (state.settled) {
                        return;
                    }
                    const timeout = state.timeoutMs;
                    state.settled = true;
                    release();
                    try {
                        this.#reportNluFailure('error', error, timeout);
                    } finally {
                        resolve();
                    }
                },
            );
        });
    }

    /**
     * Пишет в лог сбой NLU-провайдера, ограничивая поток сообщений:
     * недоступный внешний сервис иначе давал бы строку на каждый запрос.
     * Не бросает: сбой пользовательского логгера не должен ронять процесс
     * из таймера и не должен оставлять turn в ожидании NLU.
     *
     * @param reason `timeout` — истёк предел ожидания, `error` — исключение провайдера
     * @param error Исключение провайдера
     * @param timeoutMs Предел ожидания для текста сообщения
     */
    #reportNluFailure(reason: 'timeout' | 'error', error: unknown, timeoutMs: number): void {
        const now = Date.now();
        if (now - this.#nluFailureLoggedAt < NLU_FAILURE_LOG_INTERVAL_MS) {
            this.#nluFailureSuppressed++;
            return;
        }
        const suppressed = this.#nluFailureSuppressed;
        this.#nluFailureLoggedAt = now;
        this.#nluFailureSuppressed = 0;
        const suffix = suppressed > 0 ? ` (подавлено аналогичных сообщений: ${suppressed})` : '';
        const reasonText =
            reason === 'timeout'
                ? `не ответил за ${timeoutMs} мс`
                : `завершился ошибкой: ${error instanceof Error ? error.message : String(error)}`;
        const text =
            `Bot:#initNLU(): NLU-плагин ${reasonText}${suffix}. ` +
            'Обработка продолжена с NLU платформы.';
        try {
            if (error === undefined) {
                this.#appContext.logError(text);
            } else {
                this.#appContext.logError(text, { error });
            }
        } catch {
            // Сбой логгера не должен менять результат запроса.
        }
    }

    /* eslint-disable require-atomic-updates*/
    /**
     * Загружает userData из БД. Без DB-адаптера отвечает синхронно: промис
     * создаётся только там, где есть что ждать.
     * @param botController Контроллер запроса
     * @param userData Модель пользователя (если подключён DB-адаптер)
     * @param localStateData Состояние из локального хранилища платформы
     * @param storageKey Ключ записи в БД (разговорная сессия, экранированная адаптером)
     * @returns `true` — пользователь новый, `false` — найден, `null` — БД не ответила
     *   (данные пользователя неизвестны, сохранять ответ этого запроса нельзя)
     */
    #initUserData(
        botController: BotController<TUserData, TPlatformState>,
        userData?: TurnUsersData,
        localStateData?: unknown,
        storageKey?: string | null,
    ): true | Promise<boolean | null> {
        if (botController.platformOptions.usedLocalStorage) {
            botController.state = localStateData as TPlatformState;
        }
        // Метод вызывается только когда localStorage платформы не используется
        // (выключен в конфиге ИЛИ платформа его не поддерживает — чат-платформы),
        // поэтому источник userData — БД, независимо от appConfig.isLocalStorage.
        if (!userData) {
            return true;
        }
        const diagnostics = this.#appContext.diagnostics;
        return diagnostics
            ? diagnostics.run(diagnostics.host(botController), () =>
                  this.#loadUserData(botController, userData, storageKey ?? botController.userId),
              )
            : this.#loadUserData(botController, userData, storageKey ?? botController.userId);
    }

    /**
     * Читает запись пользователя из БД (часть {@link #initUserData}).
     * @param botController Контроллер запроса
     * @param userData Модель пользователя
     * @param storageKey Ключ записи в БД: в группах — пара «пользователь + чат»,
     *   экранированная адаптером; настоящий `userId` контроллера не затрагивается
     * @returns `true` — пользователь новый, `false` — найден, `null` — БД не ответила
     */
    async #loadUserData(
        botController: BotController<TUserData, TPlatformState>,
        userData: TurnUsersData,
        storageKey: string | number | null,
    ): Promise<boolean | null> {
        if (storageKey === null || storageKey === '') {
            return true;
        }
        // userId уникален только в пределах платформы.
        const query = {
            userId: storageKey,
            platform: userData.platform,
        };
        // where(), а не whereOne(): только так «не найдено» отличается от ошибки БД.
        const db = userData.database;
        const res = db === this.#appContext.database ? await userData.where(query, true) : null;
        if (db !== this.#appContext.database) {
            this.#appContext.logWarn(
                'БД сменилась при чтении userData. Состояние запроса не будет сохранено.',
            );
            return null;
        }
        if (res?.status) {
            userData.initForTurn(db.adapter?.getValue(res) ?? null);
            const loaded = userData.data as unknown;
            // Повреждённая запись (битый JSON или NULL в колонке data) не должна
            // ронять каждый следующий запрос TypeError на userData.oldIntentName.
            if (loaded !== null && typeof loaded === 'object' && !Array.isArray(loaded)) {
                botController.userData = loaded as TUserData;
            } else {
                botController.userData = {} as TUserData;
                this.#appContext.logWarn(
                    `Bot:run(): данные пользователя "${String(botController.userId)}" повреждены или отсутствуют — запрос обработан с пустыми userData без записи в БД.`,
                );
                return null;
            }
            return false;
        }
        if (!botController.userData) {
            botController.userData = {} as TUserData;
        }
        if (res?.error) {
            this.#appContext.diagnostics?.error(
                this.#appContext.diagnostics.host(botController),
                'persist',
                res.error,
                undefined,
                true,
            );
            this.#appContext.logError(
                `Bot:run(): Не удалось загрузить данные пользователя "${String(botController.userId)}": ` +
                    'запрос обработан с пустыми userData, изменения не сохранены.',
                { error: res.error },
            );
            return null;
        }
        userData.userId = botController.userId;
        userData.meta = botController.userMeta as Record<string, unknown>;
        return true;
    }

    /**
     * Ключ разговорной сессии запроса: пользователь и чат.
     *
     * Без БД ключ учитывает темы личного чата и резервирует префикс JSON.
     * Для БД сохраняется формат существующих записей. Подробнее в formatSessionKey.
     *
     * Ключ вычисляется один раз после разбора запроса адаптером и передаётся
     * и в очередь конкурентности, и в хранилище состояния: очередь и состояние
     * одного разговора не могут разойтись.
     */
    #getSessionKey(botController: BotController<TUserData, TPlatformState>): string | null {
        const custom = this.#appContext.appConfig.conversationKey;
        if (custom) {
            return custom(botController);
        }
        const userId = botController.userId;
        if (userId === null || userId === undefined || userId === '') {
            this.#warnEmptySessionKey(botController);
            return null;
        }
        return formatSessionKey(
            userId,
            botController.chatId,
            botController.threadId,
            !!this.#appContext.database.adapter,
        );
    }

    /**
     * Предупреждает один раз на платформу, что у запроса нет ключа разговорной
     * сессии: адаптер оставил `userId` пустым, поэтому очередь конкурентности и
     * состояние (БД, сессия в памяти) для таких запросов не работают, а handler
     * может записать userData, которое негде сохранить. Пустой ключ от своего
     * `conversationKey` — намеренный и сюда не попадает.
     * @param botController Контроллер запроса
     */
    #warnEmptySessionKey(botController: BotController<TUserData, TPlatformState>): void {
        const appType = botController.appType;
        if (!appType || this.#warnedEmptySessionKey.has(appType)) {
            return;
        }
        this.#warnedEmptySessionKey.add(appType);
        this.#appContext.logWarn(
            `Bot:run(): у запроса платформы "${appType}" пустой userId, поэтому нет ключа разговорной ` +
                'сессии: очередь конкурентности и состояние (БД, сессия в памяти) для него отключены, ' +
                'userData не сохранится. Проверьте payload или setQueryData() адаптера.',
            { platform: appType },
        );
    }

    /**
     * Подготовка storage-состояния запроса: localStorage платформы или БД.
     *
     * Включает диагностику конфигурации (isLocalStorage без поддержки
     * платформы) с дедуплицированным предупреждением (выводится один раз
     * на платформу) и загружает userData.
     *
     * @param botController Контроллер запроса
     * @param platformClass Адаптер платформы
     * @param userData Модель пользователя (если подключён DB-адаптер)
     * @param appType Тип платформы (для дедупликации предупреждений)
     * @param sessionKey Ключ разговорной сессии (ключ memory-сессии)
     * @param storageKey Ключ записи в БД (`sessionKey`, экранированный адаптером);
     *   `null`, если DB-адаптера нет
     * @returns Флаг локального хранилища, признак нового пользователя (`null` — БД не ответила) и ключ
     * сессии в памяти (`null`, если сессия в памяти не используется). Промис — только
     * если localStorage платформы или БД ответили асинхронно.
     */
    #initRequestState(
        botController: BotController<TUserData, TPlatformState>,
        platformClass: IPlatformAdapter,
        userData: TurnUsersData | undefined,
        appType: TAppType,
        sessionKey: string | null,
        storageKey: string | null,
    ): IRequestState | Promise<IRequestState> {
        const diagnostics = this.#appContext.diagnostics;
        diagnostics?.loading(botController);
        botController.platformOptions.usedLocalStorage =
            platformClass.isLocalStorage(botController);
        const isLocalStorage: boolean =
            this.#appContext.appConfig.isLocalStorage &&
            botController.platformOptions.usedLocalStorage;

        let memoryStore: MemorySessionStorage<IUserData> | null = null;
        let memoryKey: string | null = null;
        if (
            this.#appContext.appConfig.isLocalStorage &&
            !botController.platformOptions.usedLocalStorage &&
            !this.#appContext.database.adapter
        ) {
            const memorySession = this.#getMemorySession(appType, botController.userId);
            if (memorySession && sessionKey !== null && sessionKey !== '') {
                memoryStore = memorySession;
                memoryKey = sessionKey;
                // Копия, а не ссылка: после переполнения лимита ожидания UserQueues
                // параллельные запросы одного пользователя получали один и тот же
                // объект и мутировали его одновременно. Сохранение в конце запроса
                // перезаписывает ссылку целиком (#saveMemorySession), поэтому снимок
                // семантику сохранения не меняет.
                const stored = memorySession.get(memoryKey);
                botController.userData = (stored ? cloneSessionData(stored) : {}) as TUserData;
            }
        }

        if (isLocalStorage) {
            const localStateData: unknown = diagnostics
                ? diagnostics.run(diagnostics.host(botController), () =>
                      platformClass.getLocalStorage(botController),
                  )
                : platformClass.getLocalStorage(botController);
            if (isPromise(localStateData)) {
                return localStateData.then((data) => {
                    botController.userData = this.#acceptLocalStateData(data, platformClass);
                    return LOCAL_STATE;
                });
            }
            botController.userData = this.#acceptLocalStateData(localStateData, platformClass);
            return LOCAL_STATE;
        } else if (!memoryKey) {
            const isNewUser = this.#initUserData(
                botController,
                userData,
                botController.state,
                storageKey,
            );
            if (isPromise(isNewUser)) {
                return isNewUser.then((res) => ({
                    isLocalStorage,
                    isNewUser: res,
                    memoryStore,
                    memoryKey,
                }));
            }
            return NO_STORAGE;
        }
        return { isLocalStorage, isNewUser: true, memoryStore, memoryKey };
    }

    /**
     * Принимает данные локального хранилища платформы с защитой от `null`:
     * контракт `getLocalStorage` допускает `null` (хранилище недоступно), но
     * разыменование `userData` на конвейере превратило бы его в TypeError
     * и 500 на каждый запрос. Предупреждение — один раз на платформу.
     * @param data Данные из `getLocalStorage` (значение, промис или `null`)
     * @param platformClass Адаптер платформы
     * @returns Данные пользователя либо пустой объект
     */
    #acceptLocalStateData(data: unknown, platformClass: IPlatformAdapter): TUserData {
        if (data !== null && data !== undefined) {
            return data as TUserData;
        }
        if (!this.#warnedNullLocalStorage.has(platformClass.platformName)) {
            this.#warnedNullLocalStorage.add(platformClass.platformName);
            this.#appContext.logWarn(
                `Bot:run(): адаптер "${platformClass.platformName}" вернул null из getLocalStorage() ` +
                    'при включённом isLocalStorage — userData будет пустым объектом на каждый запрос. ' +
                    'Реализуйте getLocalStorage/setLocalStorage в адаптере или выключите isLocalStorage.',
            );
        }
        return {} as TUserData;
    }

    /**
     * Возвращает сессию в памяти процесса (создаёт при первом обращении) и один
     * раз на платформу предупреждает, где живут данные.
     *
     * @param appType Тип платформы (для дедупликации предупреждений)
     * @param userId Пользователь запроса (для метаданных лога)
     * @returns Хранилище или `null`, если сессия в памяти отключена (`memorySession: false`)
     */
    #getMemorySession(
        appType: TAppType,
        userId: string | number | null | undefined,
    ): MemorySessionStorage<IUserData> | null {
        const config = this.#appContext.appConfig.memorySession;
        let storage: MemorySessionStorage<IUserData> | null | undefined = null;
        if (config !== false) {
            storage = this.#memorySessions.get(appType);
            if (storage === undefined) {
                storage = new MemorySessionStorage<IUserData>(config);
                this.#memorySessions.set(appType, storage);
            }
        }
        // Предупреждение зависит только от конфигурации, а не от запроса —
        // достаточно вывести его один раз на платформу.
        if (!this.#warnedNoLocalStoragePlatforms.has(appType)) {
            this.#warnedNoLocalStoragePlatforms.add(appType);
            this.#appContext.logWarn(this.#getMemorySessionWarning(appType, storage), {
                platform: appType,
                userId,
            });
        }
        return storage;
    }

    /**
     * Текст предупреждения о хранении userData без БД и localStorage платформы.
     *
     * @param appType Тип платформы
     * @param storage Сессия в памяти или `null`, если она отключена
     * @returns Текст предупреждения
     */
    #getMemorySessionWarning(
        appType: TAppType,
        storage: MemorySessionStorage<IUserData> | null,
    ): string {
        const prefix =
            `Bot:run(): Платформа "${appType}" не поддерживает локальное хранилище, ` +
            'а DB-адаптер не подключён';
        if (!storage) {
            return (
                `${prefix}, сессия в памяти отключена (memorySession: false). ` +
                'userData не будет сохраняться между запросами. ' +
                'Подключите DB-адаптер (FileAdapter/MongoAdapter).'
            );
        }
        const ttl = storage.ttl
            ? `${Math.round(storage.ttl / 60000)} мин. с последнего запроса`
            : 'без ограничения по времени';
        return (
            `${prefix} — userData хранится в памяти процесса ` +
            `(до ${storage.maxSize} разговоров, ${ttl}). ` +
            'Данные теряются при перезапуске и не разделяются между процессами ' +
            '(кластер, несколько реплик, serverless). ' +
            'Для надёжного хранения подключите DB-адаптер (FileAdapter/MongoAdapter).'
        );
    }

    /**
     * Запуск логики приложения без диагностики — горячий путь запроса.
     *
     * Единственный async-уровень конвейера в обычной ветке: вложенные шаги
     * отдают промис только там, где действительно есть что ждать (БД,
     * асинхронный адаптер или обработчик). Диагностика вынесена в
     * {@link #runAppDiag}: её вызовы и проверки не должны удлинять самую частую
     * ветку запроса.
     *
     * @param botController Контроллер с бизнес-логикой приложения
     * @param platformClass Адаптер платформы запроса
     * @param appType Тип платформы
     * @param release Запись встроенной очереди или функция внешнего провайдера
     * @param sessionKey Ключ разговорной сессии (ключ memory-сессии и БД)
     * @param onCompleted Хук диагностической обёртки: вызывается после ответа
     *   адаптера, но до освобождения очереди и счётчика close()
     * @returns Ответ платформы
     */
    async #runAppCore(
        botController: BotController<TUserData, TPlatformState>,
        platformClass: IPlatformAdapter,
        appType: TAppType,
        release: (() => void | Promise<void>) | IUserQueueEntry | null,
        sessionKey: string | null,
        onCompleted?: (shouldProceed: boolean) => void,
    ): Promise<TRunResult> {
        this.#operations.start();
        // Хуки фиксируются на входе turn: подписка во время обработки начнёт
        // работать со следующего запроса, а отписка не оборвёт текущий.
        const registry = this.#turnHooks;
        const hookRun =
            registry === null || !registry.hasHandlers
                ? null
                : new TurnHookRun(registry, botController, appType, sessionKey, performance.now());
        try {
            const db = this.#appContext.database;
            const userData =
                db.adapter &&
                (db.isSendConnect || (await this.#appContext.databaseLifecycle.connect()))
                    ? this.#createUserModel(db, platformClass)
                    : undefined;
            const storageKey = userData ? userData.escapeString(sessionKey ?? '') : null;
            const stateRes = this.#initRequestState(
                botController,
                platformClass,
                userData,
                appType,
                sessionKey,
                storageKey,
            );
            const state = isPromise(stateRes) ? await stateRes : stateRes;

            const beforeHooks = hookRun?.beforeTurn();
            if (beforeHooks) {
                await beforeHooks;
            }
            const middleware = this.#prepareMiddleware(botController, platformClass, appType);
            const middlewareResult = isPromise(middleware) ? await middleware : middleware;
            const middlewareFailure = middlewareFailureOf(middlewareResult);
            const shouldProceed = middlewareResult === true;

            let content: string | object | undefined;
            try {
                const executed = this.#executeTurn(
                    botController,
                    platformClass,
                    shouldProceed,
                    hookRun,
                    middlewareFailure,
                );
                content = isPromise(executed)
                    ? await (executed as Promise<string | object>)
                    : executed;
            } finally {
                const persisted = this.#persistTurn(
                    botController,
                    appType,
                    userData,
                    state,
                    storageKey,
                    hookRun,
                    content !== undefined,
                );
                if (persisted) {
                    await persisted;
                }
            }

            if (botController.platformOptions.error) {
                this.#appContext.logError(botController.platformOptions.error);
            }
            onCompleted?.(shouldProceed);
            return content;
        } finally {
            // Контроллер общий для тестовых запросов: сбрасываем его и при ошибке,
            // иначе следующий человек унаследует userData предыдущего.
            if (this.#$botController) {
                this._clearState(botController);
            }
            // Очередь освобождается до того, как вызывающий код получит ответ:
            // следующий запрос пользователя пойдёт без ожидания.
            if (typeof release === 'function') {
                const released = this.#releaseTurn(release);
                if (isPromise(released)) {
                    await released;
                }
            } else if (release !== null) {
                // Быстрый путь: владение снимается сбросом owner, без замыкания.
                release.owner = null;
            }
            this.#operations.finish();
        }
    }

    /**
     * Handler и ответ адаптера с хуками стадий `afterHandler`/`afterResponse`.
     *
     * Ошибка handler'а или формирования ответа не теряется: хук получает её как
     * `outcome: 'error'`, после чего исключение пробрасывается вызывающему.
     *
     * @param botController Контроллер запроса
     * @param platformClass Адаптер платформы
     * @param shouldProceed `false`, если middleware прервал обработку
     * @param hookRun Хуки текущего turn; `null`, если их нет
     * @param middlewareFailure Ошибка middleware, остановившая цепочку; `null` при успехе
     * @returns Ответ платформы
     */
    #executeTurn(
        botController: BotController<TUserData, TPlatformState>,
        platformClass: IPlatformAdapter,
        shouldProceed: boolean,
        hookRun: TurnHookRun | null,
        middlewareFailure: IMiddlewareFailure | null,
    ): string | object | Promise<string | object> {
        let handler: void | Promise<void> = undefined;
        try {
            if (shouldProceed) {
                this.#setOldIntentName(botController);
                hookRun?.startHandler();
                handler = botController.run();
            }
        } catch (error) {
            return throwAfter(hookRun?.failed(false, error), error);
        }
        if (hookRun) {
            return this.#respondWithHooks(
                botController,
                platformClass,
                shouldProceed,
                hookRun,
                handler,
                middlewareFailure,
            );
        }
        return handler
            ? handler.then(
                  this.#getPlatformContent.bind(this, botController, platformClass, shouldProceed),
              )
            : this.#getPlatformContent(botController, platformClass, shouldProceed);
    }

    /** Завершает обработку с хуками и сообщает, на какой стадии возник отказ. */
    async #respondWithHooks(
        botController: BotController<TUserData, TPlatformState>,
        platformClass: IPlatformAdapter,
        shouldProceed: boolean,
        hookRun: TurnHookRun,
        handler: void | Promise<void>,
        middlewareFailure: IMiddlewareFailure | null,
    ): Promise<string | object> {
        let afterHandlerDone = false;
        try {
            if (middlewareFailure) {
                const failedHooks = hookRun.failed(false, middlewareFailure.error);
                if (failedHooks) {
                    await failedHooks;
                }
                afterHandlerDone = true;
            } else {
                if (handler) {
                    await handler;
                }
                const handlerHooks = hookRun.afterHandler(
                    !shouldProceed || this.#appContext.wasCommandBlocked(botController),
                );
                if (handlerHooks) {
                    await handlerHooks;
                }
                afterHandlerDone = true;
            }
            // Ответ собирается всегда, даже если middleware прервал обработку:
            // getContent() адаптера оформит выставленный middleware текст
            // в валидный для платформы ответ.
            const contentRes = this.#getPlatformContent(
                botController,
                platformClass,
                shouldProceed,
            );
            const content = isPromise(contentRes)
                ? await (contentRes as Promise<string | object>)
                : contentRes;
            const responseHooks = hookRun.afterResponse(content);
            if (responseHooks) {
                await responseHooks;
            }
            return content;
        } catch (error) {
            // До завершения handler'а стадия afterHandler ещё не вызывалась:
            // ошибка принадлежит ей. После — упало формирование ответа.
            const failedHooks = hookRun.failed(afterHandlerDone, error);
            if (failedHooks) {
                await failedHooks;
            }
            throw error;
        }
    }

    /**
     * Сохраняет состояние запроса и вызывает `afterSave`.
     *
     * @param botController Контроллер запроса
     * @param appType Тип платформы
     * @param userData Модель пользователя при подключённой БД
     * @param state Выбранное хранилище и результат чтения
     * @param storageKey Ключ записи в БД
     * @param hookRun Хуки текущего turn; `null`, если их нет
     * @param responseReady Адаптер уже сформировал ответ
     * @returns Промис, если запись или хук выполняются асинхронно
     */
    #persistTurn(
        botController: BotController<TUserData, TPlatformState>,
        appType: TAppType,
        userData: TurnUsersData | undefined,
        state: IRequestState,
        storageKey: string | null,
        hookRun: TurnHookRun | null,
        responseReady: boolean,
    ): void | Promise<void> {
        let saved: Promise<void> | undefined;
        try {
            if (state.memoryStore && state.memoryKey !== null) {
                this.#saveMemorySession(state.memoryStore, state.memoryKey, botController.userData);
            } else if (userData) {
                saved = this.#saveUserData(
                    botController,
                    userData,
                    state,
                    storageKey,
                    hookRun,
                    responseReady,
                );
            } else if (!state.isLocalStorage && botController.thisIntentName !== null) {
                this.#warnNoStatePersistence(appType);
            }
        } catch (error) {
            return this.#failSave(hookRun, error);
        }
        if (hookRun === null) {
            return saved;
        }
        return saved
            ? saved.then(
                  () => hookRun.saved() ?? undefined,
                  (error: unknown) => this.#failSave(hookRun, error),
              )
            : (hookRun.saved() ?? undefined);
    }

    /** Уведомляет afterSave об отказе и передаёт ошибку вызывающему. */
    #failSave(hookRun: TurnHookRun | null, error: unknown): never | Promise<never> {
        hookRun?.saveFailed(error);
        return throwAfter(hookRun?.saved(), error);
    }

    /**
     * Запуск запроса с диагностикой: тонкая обёртка над {@link #runAppCore}.
     *
     * `finish` вызывается из ядра после ответа адаптера, но до освобождения
     * очереди и счётчика close(); `detach` выполняется после завершения ядра.
     *
     * @param diagnostics Включённая диагностика запроса
     * @param botController Контроллер с бизнес-логикой приложения
     * @param platformClass Адаптер платформы запроса
     * @param appType Тип платформы
     * @param release Запись встроенной очереди или функция внешнего провайдера
     * @param sessionKey Ключ разговорной сессии (ключ memory-сессии и БД)
     * @returns Ответ платформы
     */
    async #runAppDiag(
        diagnostics: Diagnostics,
        botController: BotController<TUserData, TPlatformState>,
        platformClass: IPlatformAdapter,
        appType: TAppType,
        release: (() => void | Promise<void>) | IUserQueueEntry | null,
        sessionKey: string | null,
    ): Promise<TRunResult> {
        try {
            return await this.#runAppCore(
                botController,
                platformClass,
                appType,
                release,
                sessionKey,
                (shouldProceed) => diagnostics.finish(botController, shouldProceed, platformClass),
            );
        } finally {
            diagnostics.detach(botController);
        }
    }

    #createUserModel(
        db: AppContext['database'],
        platform: IPlatformAdapter,
    ): TurnUsersData | undefined {
        // Между завершением connect() и продолжением запроса адаптер могли заменить.
        if (db !== this.#appContext.database) {
            return undefined;
        }
        const model = new TurnUsersData(this.#appContext);
        model.platform = platform.platformName;
        return model;
    }

    /** Запускает middleware платформы и общие обработчики. */
    #prepareMiddleware(
        controller: BotController<TUserData, TPlatformState>,
        platform: IPlatformAdapter,
        appType: TAppType,
    ): boolean | IMiddlewareFailure | Promise<boolean | IMiddlewareFailure> {
        this.#showTypingIfConfigured(controller, platform);
        truncateUserCommand(controller);
        const nlu = this.#initNLU(controller);
        if (isPromise(nlu)) {
            // Асинхронный NLU обязан завершиться до middleware: они могут читать
            // controller.nlu, а команды ищутся уже после них.
            return nlu.then(() => this.#runPreparedMiddlewares(controller, appType));
        }
        return this.#runPreparedMiddlewares(controller, appType);
    }

    /**
     * Запускает middleware-цепочки после NLU.
     *
     * Диагностический этап `middleware` стартует здесь, а не до ожидания NLU:
     * иначе таймаут внешнего провайдера засчитывался бы как время middleware.
     *
     * @param controller Контроллер запроса
     * @param appType Тип платформы
     * @returns `true`, если handler можно запускать
     */
    #runPreparedMiddlewares(
        controller: BotController<TUserData, TPlatformState>,
        appType: TAppType,
    ): boolean | IMiddlewareFailure | Promise<boolean | IMiddlewareFailure> {
        const diagnostics = this.#appContext.diagnostics;
        diagnostics?.stage(diagnostics.host(controller), 'middleware');
        return this.#globalMiddlewares.length || this.#platformMiddlewares[appType]?.length
            ? this.#runMiddlewares(controller, appType)
            : true;
    }

    /**
     * Освобождает слот очереди после запроса. Синхронная для in-memory очереди:
     * промис возвращается только внешнему провайдеру. Ошибка логируется и не
     * подменяет результат запроса.
     * @param release Функция освобождения или `null`, если очередь не использовалась
     * @returns Промис, если провайдер освобождает слот асинхронно
     */
    #releaseTurn(release: (() => void | Promise<void>) | null): void | Promise<void> {
        if (release === null) {
            return;
        }
        try {
            const released = release();
            if (isPromise(released)) {
                return released.catch((error: unknown) => {
                    this.#appContext.logError('Bot: очередь не смогла освободить слот разговора.', {
                        error,
                    });
                });
            }
        } catch (error) {
            this.#appContext.logError('Bot: очередь не смогла освободить слот разговора.', {
                error,
            });
        }
    }

    /**
     * Вход опции `autoTyping`: «печатает» показывается, когда запрос принят в
     * обработку после получения слота очереди, до middleware и обработчика.
     * @param controller Контроллер запроса (адрес чата заполнен адаптером)
     * @param adapter Адаптер платформы запроса
     */
    #showTypingIfConfigured(controller: BotController, adapter: IPlatformAdapter): void {
        if (this.#appContext.appConfig.autoTyping) {
            this.#showAutoTyping(controller, adapter);
        }
    }

    /**
     * Показывает «печатает» для опции `autoTyping` — до middleware и бизнес-логики.
     * Индикатор — несущественный эффект: любая ошибка пишется в лог и не влияет
     * на обработку запроса.
     * @param controller Контроллер запроса (адрес чата уже заполнен адаптером)
     * @param adapter Адаптер платформы запроса
     */
    #showAutoTyping(controller: BotController, adapter: IPlatformAdapter): void {
        const sendTyping = adapter.sendTyping;
        if (!sendTyping) {
            return;
        }
        const reportError = (e: unknown): void => {
            this.#appContext.logWarn('Bot: autoTyping не смог показать «печатает».', { error: e });
        };
        let result: boolean | Promise<boolean>;
        try {
            // Без bind(): замыкание на каждый запрос не нужно, this передаём .call
            result = sendTyping.call(adapter, controller);
        } catch (e) {
            reportError(e);
            return;
        }
        if (result instanceof Promise) {
            result.catch(reportError);
        }
    }

    /**
     * Предупреждает (один раз на платформу), когда шаг или форма использовались
     * в запросе, а персистентности нет: ни DB-адаптера, ни localStorage платформы,
     * ни сессии в памяти. Существующее предупреждение памяти (`#getMemorySessionWarning`)
     * срабатывает только в ветке `isLocalStorage: true` — дефолтный конфиг молчал,
     * и форма «не работала» без объяснения.
     * @param appType Платформа запроса
     */
    #warnNoStatePersistence(appType: TAppType): void {
        if (this.#warnedNoStatePersistence.has(appType)) {
            return;
        }
        this.#warnedNoStatePersistence.add(appType);
        this.#appContext.logWarn(
            `Bot:run(): на платформе "${appType}" использовались шаги или формы, но хранить состояние некуда: ` +
                'DB-адаптер не подключён, localStorage платформы недоступен, сессия в памяти не активна — ' +
                'прогресс не сохранится между запросами. Подключите DB-адаптер (FileAdapter/MongoAdapter), ' +
                'задайте isLocalStorage: true или оставьте сессию в памяти включённой.',
            { platform: appType },
        );
    }

    /**
     * Сохраняет userData в сессию в памяти процесса. Пустые данные не храним:
     * бот, не использующий userData, не занимает память под каждого пользователя.
     *
     * @param storage Хранилище сессий платформы текущего запроса
     * @param key Ключ разговорной сессии (userId или userId_chatId[_threadId])
     * @param data Данные пользователя после обработки запроса
     */
    #saveMemorySession(
        storage: MemorySessionStorage<IUserData>,
        key: string,
        data: TUserData,
    ): void {
        if (data && keysCount(data)) {
            // Сохраняется ссылка: clearStoreData() переприсваивает userData
            // новым объектом, поэтому сохранённые данные не обнуляются.
            storage.set(key, data);
        } else {
            storage.delete(key);
        }
    }

    /**
     * Сохраняет данные пользователя в БД после обработки запроса.
     * Если пользователь новый — выполняется insert, иначе — update.
     * @param botController Контроллер с данными текущего запроса
     * @param userData Экземпляр модели для работы с данными пользователя
     * @param state Результат чтения. При isNewUser=null запись пропускается.
     * @param storageKey Ключ записи в БД (разговорная сессия, экранированная адаптером)
     * @param hookRun Хуки текущего запроса
     * @param responseReady Адаптер уже сформировал ответ
     * @returns Промис записи в БД; `undefined`, если сохранять нечего
     */
    #saveUserData(
        botController: BotController<TUserData, TPlatformState>,
        userData: TurnUsersData,
        state: IRequestState,
        storageKey: string | null,
        hookRun: TurnHookRun | null,
        responseReady: boolean,
    ): Promise<void> | undefined {
        const { isNewUser, isLocalStorage } = state;
        if (
            isNewUser === null ||
            storageKey === null ||
            storageKey === '' ||
            (isLocalStorage &&
                (!botController.state ||
                    (botController.state as unknown as object) ===
                        (botController.userData as unknown as object)))
        ) {
            return undefined;
        }
        const diagnostics = this.#appContext.diagnostics;
        diagnostics?.loading(botController);
        return diagnostics
            ? diagnostics.run(diagnostics.host(botController), () =>
                  this.#storeUserData(
                      botController,
                      userData,
                      isNewUser,
                      storageKey,
                      hookRun,
                      responseReady,
                  ),
              )
            : this.#storeUserData(
                  botController,
                  userData,
                  isNewUser,
                  storageKey,
                  hookRun,
                  responseReady,
              );
    }

    /**
     * Записывает userData в БД (часть {@link #saveUserData}): insert для нового
     * пользователя, update — для существующего. Ошибка БД пишется в лог.
     * @param botController Контроллер с данными текущего запроса
     * @param userData Модель пользователя
     * @param isNewUser true, если пользователь новый
     * @param storageKey Ключ записи в БД: разговорная сессия, экранированная адаптером
     * @param hookRun Хуки текущего запроса
     * @param responseReady Адаптер уже сформировал ответ
     */
    async #storeUserData(
        botController: BotController<TUserData, TPlatformState>,
        userData: TurnUsersData,
        isNewUser: boolean,
        storageKey: string | null,
        hookRun: TurnHookRun | null,
        responseReady: boolean,
    ): Promise<void> {
        userData.userId = storageKey;
        userData.data = botController.userData;
        const userId = botController.userId;
        let error: unknown;
        let declined = false;
        try {
            const saved =
                userData.database === this.#appContext.database &&
                (isNewUser ? await userData.save(true) : await userData.update());
            if (saved !== false) {
                return;
            }
            error = new Error(
                userData.database === this.#appContext.database
                    ? 'Адаптер БД вернул false при записи userData'
                    : 'БД сменилась во время запроса. Запись userData отменена.',
            );
            declined = true;
        } catch (cause) {
            error = cause;
        }
        this.#appContext.diagnostics?.error(
            this.#appContext.diagnostics.host(botController),
            'persist',
            error,
            undefined,
            true,
        );
        this.#appContext.logError(
            `Bot:run(): ошибка записи данных пользователя "${userId}" (${isNewUser ? 'insert' : 'update'}).`,
            { error },
        );
        // При false сохраняем контракт run(). Готовый ответ вебхука подтверждаем,
        // чтобы повторная доставка не дублировала отправку.
        if (!declined && !(responseReady && this.#dbWebhooks.has(botController))) {
            throw error;
        }
        hookRun?.saveFailed(error);
    }

    /**
     * Переводит текст через слот `plugins.i18n` перед формированием ответа.
     * @param botController Контроллер текущего запроса
     */
    #applyResponseI18n(botController: BotController<TUserData, TPlatformState>): void {
        const i18n = this.#appContext.plugins['i18n'];
        if (!i18n || !botController.text) {
            return;
        }
        botController.text =
            typeof i18n === 'function'
                ? i18n(botController.text)
                : i18n.getData(botController.text);
    }

    /**
     * Предупреждает о запрошенной скрытости, которую платформа не умеет: контроллер
     * выставил `platformOptions.ephemeral`, а у адаптера нет capability
     * `sendEphemeral`. На пути синхронного ответа отказать нельзя — вебхук ждёт
     * корректное тело, поэтому ответ уходит публично, но молчаливой деградации
     * видимости нет: предупреждение в логе один раз на платформу за жизнь
     * процесса. Проактивный вариант ({@link Bot.ephemeral}) в той же ситуации
     * бросает `BotUnsupportedError` вместо отправки.
     * @param botController Контроллер текущего запроса
     * @param platformClass Адаптер платформы
     */
    #warnEphemeralUnsupported(
        botController: BotController<TUserData, TPlatformState>,
        platformClass: IPlatformAdapter,
    ): void {
        if (
            botController.platformOptions.ephemeral !== true ||
            typeof platformClass.sendEphemeral === 'function'
        ) {
            return;
        }
        const appType = botController.appType;
        if (!appType || this.#warnedNoEphemeralPlatforms.has(appType)) {
            return;
        }
        this.#warnedNoEphemeralPlatforms.add(appType);
        this.#appContext.logWarn(
            `Bot:run(): контроллер запросил скрытый ответ (platformOptions.ephemeral), но адаптер ` +
                `платформы "${appType}" его не поддерживает (нет sendEphemeral) — ответ уйдёт ` +
                'публично. Не передавайте через этот флаг чувствительные данные на данной платформе; ' +
                'для проактивной отправки используйте bot.ephemeral(), который в такой ситуации ' +
                'бросает BotUnsupportedError.',
        );
    }

    #setOldIntentName(botController: BotController<TUserData, TPlatformState>): void {
        if (
            !botController.oldIntentName &&
            botController.userData &&
            botController.userData.oldIntentName
        ) {
            botController.oldIntentName = botController.userData.oldIntentName;
        } else if (
            !botController.oldIntentName &&
            botController.state &&
            typeof botController.state === 'object' &&
            botController.state.oldIntentName
        ) {
            botController.oldIntentName = botController.state.oldIntentName as string;
        }
    }

    /**
     * Валидация результата работы адаптера платформы: пустые контент/контроллер логируются предупреждением
     * @param {object|string} content Результат адаптера (объект ответа или текст); null/undefined дают пустой ответ
     * @param {BotController} botController Контроллер текущего запроса (платформа для лога берётся из platformOptions)
     * @private
     */
    #validateAdapterResult(
        content: object | string,
        botController: BotController<TUserData, TPlatformState>,
    ): object | string {
        if (content === null || content === undefined) {
            this.#appContext.logWarn(
                `Bot:#getPlatformContent(): Адаптер платформы вернул null/undefined из getContent(). Ответ будет пустым.`,
                { platform: botController.platformOptions },
            );
            return '';
        }
        return content;
    }

    /**
     * Проставляет oldIntentName в userData или state и возвращает актуальный размер userData.
     *
     * При `clearStep === false` (middleware остановил запрос, handler не выполнялся)
     * ранее сохранённый шаг не сбрасывается: отказ middleware не должен завершать
     * активный шаг или форму пользователя.
     * @param botController Контроллер текущего запроса
     * @param clearStep Сбрасывать шаг, когда текущий обработчик не задал новый
     * @returns Количество значимых полей в userData
     */
    #applyOldIntentName(
        botController: BotController<TUserData, TPlatformState>,
        clearStep: boolean = true,
    ): number {
        let userDataLength = keysCount(botController.userData);
        if (botController.thisIntentName !== null) {
            if (botController.state && userDataLength === 0) {
                botController.state.oldIntentName = botController.thisIntentName;
            } else {
                botController.userData.oldIntentName = botController.thisIntentName;
            }
            return keysCount(botController.userData);
        }
        if (!clearStep) {
            return userDataLength;
        }
        // В Алисе в любом случае будет какое-то поле, так как если ничего не будет, то данные просто не обновятся.
        // Поэтому в oldIntentName в любом случае необходимо писать null
        if (botController.userData.oldIntentName !== undefined) {
            userDataLength--;
            botController.userData.oldIntentName = null;
        }
        if (botController.state?.oldIntentName !== undefined) {
            botController.state.oldIntentName = null;
        }
        return userDataLength;
    }

    /**
     * Выбирает данные, которые нужно отдать платформе как состояние диалога.
     *
     * @param botController Контроллер текущего запроса
     * @param userDataLength Количество значимых полей в userData
     * @returns Данные состояния либо `undefined`, если сохранять нечего
     */
    #getStateData(
        botController: BotController<TUserData, TPlatformState>,
        userDataLength: number,
    ): Record<string, unknown> | undefined {
        if (
            this.#appContext.appConfig.isLocalStorage &&
            botController.platformOptions.usedLocalStorage
        ) {
            if (this.#appContext.database.adapter) {
                return (
                    botController.state && keysCount(botController.state)
                        ? botController.state
                        : botController.userData
                ) as Record<string, unknown>;
            }
            return (userDataLength ? botController.userData : botController.state) as Record<
                string,
                unknown
            >;
        }
        if (botController.state && keysCount(botController.state)) {
            return botController.state as Record<string, unknown>;
        }
        return undefined;
    }

    /**
     * Формирует ответ платформы и сохраняет состояние в её локальное хранилище.
     * Синхронный адаптер отвечает без промиса.
     * @param botController Контроллер текущего запроса
     * @param platformClass Адаптер платформы
     * @param clearStep Сбрасывать шаг, когда handler не выполнялся (false — middleware остановил запрос)
     * @returns Ответ платформы (или промис, если адаптер асинхронный)
     */
    #getPlatformContent(
        botController: BotController<TUserData, TPlatformState>,
        platformClass: IPlatformAdapter,
        clearStep: boolean = true,
    ): string | object | Promise<string | object> {
        this.#applyResponseI18n(botController);
        if (platformClass.isVoice && botController.tts === null) {
            botController.tts = botController.text;
        }
        this.#warnEphemeralUnsupported(botController, platformClass);
        const userDataLength = this.#applyOldIntentName(botController, clearStep);
        const stateData = this.#getStateData(botController, userDataLength);
        if (botController.isSendRating) {
            const rating = platformClass.getRatingContext(botController);
            return isPromise(rating)
                ? (rating as Promise<string | object>).then(
                      this.#finishPlatformContent.bind(
                          this,
                          botController,
                          platformClass,
                          stateData,
                      ),
                  )
                : this.#finishPlatformContent(botController, platformClass, stateData, rating);
        }
        if (botController.state && userDataLength === 0) {
            // При isLocalStorage=true state и userData могут совпадать.
            // Безопасное приведение через unknown, т.к. в этом режиме типы эквивалентны.
            botController.userData = botController.state as unknown as TUserData;
        }
        // Ответ адаптера дожидаемся до валидации: проверка на null должна
        // применяться к ответу, а не к промису. Заодно состояние сохраняется уже
        // после готового ответа.
        const diagnostics = this.#appContext.diagnostics;
        diagnostics?.stage(diagnostics.host(botController), 'response');
        const raw = diagnostics
            ? this.#getContentWithDiagnostics(diagnostics, botController, platformClass, stateData)
            : platformClass.getContent(botController, stateData);
        return isPromise(raw)
            ? (raw as Promise<string | object>).then(
                  this.#finishAdapterResponse.bind(this, botController, platformClass, stateData),
              )
            : this.#finishAdapterResponse(botController, platformClass, stateData, raw);
    }

    /** Читает и вызывает метод адаптера внутри контекста ответа. */
    #getContentWithDiagnostics(
        diagnostics: Diagnostics,
        botController: BotController<TUserData, TPlatformState>,
        platformClass: IPlatformAdapter,
        stateData: Record<string, unknown> | undefined,
    ): ReturnType<IPlatformAdapter['getContent']> {
        return diagnostics.run(diagnostics.host(botController), () =>
            platformClass.getContent(botController, stateData),
        );
    }

    /** Проверяет ответ адаптера до сохранения состояния. */
    #finishAdapterResponse(
        botController: BotController<TUserData, TPlatformState>,
        platformClass: IPlatformAdapter,
        stateData: Record<string, unknown> | undefined,
        content: string | object,
    ): string | object | Promise<string | object> {
        return this.#finishPlatformContent(
            botController,
            platformClass,
            stateData,
            this.#validateAdapterResult(content, botController),
        );
    }

    /**
     * Сохраняет состояние в локальное хранилище платформы после готового ответа.
     * @param botController Контроллер текущего запроса
     * @param platformClass Адаптер платформы
     * @param stateData Состояние для сохранения
     * @param content Готовый ответ платформы
     * @returns Ответ платформы (промис — если хранилище асинхронное)
     */
    #finishPlatformContent(
        botController: BotController<TUserData, TPlatformState>,
        platformClass: IPlatformAdapter,
        stateData: Record<string, unknown> | undefined,
        content: string | object,
    ): string | object | Promise<string | object> {
        // Пустое состояние сохранять нечего: у платформ с внешним хранилищем
        // (SmartApp) такой вызов уходил лишним HTTP-запросом на каждый ответ.
        if (botController.platformOptions.usedLocalStorage && stateData) {
            return this.#savePlatformState(botController, platformClass, stateData, content);
        }
        return content;
    }

    /** Возвращает ответ после сохранения непустого состояния на платформе. */
    #savePlatformState(
        botController: BotController<TUserData, TPlatformState>,
        platformClass: IPlatformAdapter,
        stateData: Record<string, unknown>,
        content: string | object,
    ): string | object | Promise<string | object> {
        const diagnostics = this.#appContext.diagnostics;
        const res = diagnostics
            ? diagnostics.run(diagnostics.host(botController), () =>
                  platformClass.setLocalStorage(stateData, botController),
              )
            : platformClass.setLocalStorage(stateData, botController);
        return res ? res.then(() => content) : content;
    }

    /**
     * Регистрирует middleware, вызываемый **до** выполнения `BotController.action()`.
     *
     * Middleware получает доступ к полному `BotController` (включая `text`, `isEnd`, `userData`, `buttons` и т.д.)
     * и может:
     * - Модифицировать контекст
     * - Прервать выполнение (если не вызвать `next()`)
     * - Выполнить логирование, tracing, rate limiting и др.
     *
     * @example
     * // Глобальный middleware (для всех платформ)
     * bot.use(async (ctx, next) => {
     *   console.log('Запрос от:', ctx.appType);
     *   await next();
     * });
     *
     * @param fn - Middleware-функция
     * @returns Текущий экземпляр `Bot` для цепочки вызовов
     */
    use(fn: MiddlewareFn): this;

    /**
     * Регистрирует middleware, вызываемый только для указанной платформы.
     *
     * @example
     * // Только для Алисы
     * bot.use(T_ALISA, async (ctx, next) => {
     *   const request = ctx.requestObject as { session?: { user_id?: string } } | null;
     *   if (!request?.session?.user_id) {
     *     ctx.text = 'Некорректный запрос';
     *     ctx.isEnd = true;
     *     // next() не вызывается → action() не запускается
     *     return;
     *   }
     *   await next();
     * });
     *
     * @param platform - Идентификатор платформы (`alisa`, `telegram`, `vk`, и т.д.)
     * @param fn - Middleware-функция
     * @returns Текущий экземпляр `Bot`
     */
    use(platform: TAppType, fn: MiddlewareFn): this;

    /**
     * Регистрирует плагин — объект, расширяющий функциональность приложения.
     *
     * Плагин может быть функцией или объектом (классом).
     * Для функции обязательно должен быть выставлен флаг `isPlugin = true`
     * (иначе она будет принята за middleware) — проще использовать хелпер `createPlugin()`.
     * Для объекта (класса) должен быть реализован метод `init(appContext: AppContext, bot: Bot)`.
     * При замене БД запросы, начавшие работу с прежней базой, не записывают userData в новую.
     *
     * @param plugin — Объект плагина, совместимый с `TPlugin`.
     * @returns Текущий экземпляр `Bot`.
     *
     * @example
     * import {AlisaAdapter} from 'umbot/plugins'
     * bot.use(new AlisaAdapter());
     */
    use(plugin: TPlugin): this;

    /**
     * Регистрирует middleware или плагин (например, адаптер платформы).
     *
     * Поддерживаются три варианта:
     * - `use(middleware)` — глобальный middleware для всех платформ.
     * - `use(platform, middleware)` — middleware только для указанной платформы.
     * - `use(plugin)` — подключает плагин (объект с `init()` или функцию с `isPlugin: true`).
     *
     * Middleware имеет доступ к `BotController` и может:
     * - модифицировать контекст (`text`, `userData`, `buttons` и т.д.),
     * - прервать обработку (если не вызвать `next()`),
     * - выполнять логирование, проверки, tracing и др.
     *
     * Плагин получает `AppContext` при инициализации и может регистрировать
     * middleware, команды или другую логику.
     *
     * Метод поддерживает цепочку вызовов.
     */
    use(arg1: TAppType | MiddlewareFn | TPlugin, arg2?: MiddlewareFn): this {
        const db = this.#appContext.database;
        const info = db.databaseInfo;
        if (typeof arg1 === 'function') {
            if ((arg1 as IPluginFn).isPlugin) {
                const fn = (arg1 as IPluginFn)(this.#appContext, this);
                this.#appContext.databaseLifecycle.register(db, info);
                if (fn) {
                    this.#plugins.push(fn);
                }
            } else {
                this.#globalMiddlewares.push(arg1 as MiddlewareFn);
            }
            return this;
        }
        if (typeof arg1 !== 'string') {
            if (db.adapter === arg1) {
                return this;
            }
            const plugin = arg1 as IPlugin;
            if (!plugin || typeof plugin.init !== 'function') {
                throw new TypeError(
                    'Bot.use(): плагин должен быть объектом с методом init(appContext, bot) ' +
                        'или функцией с флагом isPlugin = true.',
                );
            }
            plugin.init(this.#appContext, this);
            this.#appContext.databaseLifecycle.register(db, info);
            if (arg1 !== this.#appContext.database.adapter) {
                this.#plugins.push(plugin);
            }
        } else if (typeof arg2 === 'function') {
            this.#platformMiddlewares[arg1] ??= [];
            this.#platformMiddlewares[arg1].push(arg2);
        } else {
            throw new TypeError(
                `Bot.use(): для платформы "${arg1}" нужно передать middleware-функцию вторым аргументом.`,
            );
        }
        return this;
    }

    /**
     * Выполняет middleware для текущего запроса
     * @param controller — Контроллер с данными запроса
     * @param appType — Тип платформы
     * @returns `true`, если цепочка дошла до handler'а; при исключении — объект с ошибкой
     */
    async #runMiddlewares(
        controller: BotController,
        appType: TAppType,
    ): Promise<boolean | IMiddlewareFailure> {
        if (appType) {
            const start = this.#appContext.usedMetric ? performance.now() : 0;

            let index = 0;
            let isEnd = false;
            let failure: IMiddlewareFailure | null = null;
            try {
                let middlewares = this.#globalMiddlewares;
                // Без async-кадра: промис middleware уходит вызвавшему напрямую, без лишнего
                // промиса и микротаска. Синхронный бросок middleware превращается в отклонённый промис.
                const next = (): Promise<void> => {
                    const mw = middlewares[index];
                    if (!mw) {
                        isEnd = true;
                        return MIDDLEWARE_CHAIN_END;
                    }
                    index++;
                    try {
                        const result = mw(controller, next);
                        // Нативный промис отдаём как есть, thenable оборачиваем:
                        // контракт next() — настоящий Promise без лишнего промиса на пути.
                        return result instanceof Promise ? result : Promise.resolve(result);
                    } catch (error) {
                        return Promise.reject(error);
                    }
                };
                // Запускаем цепочку
                await next();
                if (isEnd && this.#platformMiddlewares[appType]?.length) {
                    isEnd = false;
                    index = 0;
                    middlewares = this.#platformMiddlewares[appType];
                    await next();
                }
            } catch (err) {
                this.#appContext.diagnostics?.error(
                    this.#appContext.diagnostics.host(controller),
                    'middleware',
                    err,
                    undefined,
                    true,
                );
                const errText =
                    err instanceof Error ? escapeLogText(err.message) : escapeLogText(err);
                this.#appContext.logError(
                    `Bot:runMiddlewares: Произошла ошибка при обработке middleware. Текст ошибки: ${errText}`,
                    {
                        error: err,
                    },
                );
                if (this.#appContext.appConfig.middlewareErrorMode === 'fail') {
                    throw err;
                }
                failure = { error: err };
            }
            if (this.#appContext.usedMetric) {
                this.#appContext.logMetric(EMetric.MIDDLEWARE, performance.now() - start, {
                    platform: appType,
                });
            }
            if (failure) {
                return failure;
            }
            return isEnd;
        }
        return true;
    }

    #$botController: BotController<TUserData, TPlatformState> | null = null;

    /**
     * Установка контроллера. Используется только для тестирования: подменяет создание нового контроллера
     * @param {BotController} botController Контроллер, который будет возвращаться вместо создания нового экземпляра
     * @protected
     */
    protected _setBotController(botController: BotController<TUserData, TPlatformState>): void {
        this.#$botController = botController;
    }

    /**
     * Контроллер, установленный через _setBotController для теста. Обычный run() его не сохраняет.
     *
     * В прикладном коде не используйте: контроллер доступен в `action()` и middleware.
     * Метод помечен `@internal` и не входит в публичные декларации пакета.
     * @internal
     */
    public getBotController(): BotController<TUserData, TPlatformState> | null {
        return this.#$botController;
    }

    /**
     * Выполняет непосредственную обработку входящего запроса от платформы.
     * Метод не запускает HTTP-сервер и не читает сокеты: он принимает уже готовый
     * payload платформы (объект или JSON-строку) и возвращает результат обработки.
     *
     * Обычно вызывается внутри {@link webhookHandle}; напрямую полезен для собственного
     * транспорта, очередей и тестов. Если `content` не передан, берётся значение
     * {@link Bot.setContent}; явный аргумент всегда приоритетнее сохранённого.
     *
     * @param {TAppType | null} [appType] Платформа запроса. `null` — определить по
     *   зарегистрированным адаптерам; для неизвестной платформы метод завершится ошибкой
     * @param {string | object | null} [content] Payload платформы: распарсенный объект или
     *   JSON-строка. Обычный текст не принимается — строка обязана быть валидным JSON,
     *   иначе `run()` бросит `BotBadRequestError`
     * @param {TBotAuth} [auth] Авторизационный токен
     * @param {string} [clientIp] IP-адрес клиента. Заполняется автоматически при обработке
     *   через {@link webhookHandle}; в {@link webhookEvent} передаётся явно. Доступен middleware
     *   (например, `ipFilter`) через `controller.platformOptions.clientIp`
     * @returns {Promise<TRunResult>} Результат обработки запроса
     * @throws {BotBadRequestError} Если payload пуст, не является JSON-объектом или
     *   платформу не удалось определить
     *
     * @example
     * ```ts
     * import { Bot } from 'umbot';
     * import { T_ALISA } from 'umbot/plugins';
     *
     * declare const bot: Bot;
     * declare const rawBody: string;
     *
     * // Разобранный payload Алисы (структура зависит от платформы)
     * const result = await bot.run(T_ALISA, {
     *     meta: { client_id: 'c', locale: 'ru-RU' },
     *     request: { command: 'привет', original_utterance: 'Привет' },
     *     session: { message_id: 1, session_id: 's', skill_id: 'sk', user_id: 'u1', new: true },
     *     version: '1.0',
     * });
     *
     * // Исходная JSON-строка, например из очереди или serverless-события
     * const fromQueue = await bot.run(T_ALISA, rawBody);
     * ```
     */
    public run(
        appType: TAppType | null = null,
        content: string | object | null = null,
        auth: TBotAuth = null,
        clientIp?: string,
    ): Promise<TRunResult> {
        // Новые внешние операции при закрытии отклоняются; продолжения уже
        // принятых доставок идут через внутренний #runRequest мимо этой проверки.
        if (this.#operations.closing) {
            return Promise.reject(
                new Error(
                    'Bot закрывается: новые запросы не принимаются. close() дожидается только уже принятых операций.',
                ),
            );
        }
        // Не async: собственный async-кадр run() стоил аллокаций на каждом запросе.
        // Ошибка всегда приходит отклонённым промисом.
        try {
            return this.#appContext.diagnostics
                ? this.#runRequest(appType, content, auth, clientIp)
                : this.#runTurn(appType, content, auth, clientIp);
        } catch (e) {
            return Promise.reject(e);
        }
    }

    /**
     * Внутренний запуск принятого turn: close() дожидается разбора, очереди
     * и выполнения. Продолжения batch не проходят проверку внешнего входа.
     * @param appType Тип приложения
     * @param content Входные данные запроса
     * @param auth Авторизационный токен
     * @param clientIp IP-адрес клиента
     * @param onAckEarly Хук раннего подтверждения: вызывается, когда адаптер
     *   разрешил ackEarly в setQueryData
     * @param ingressHost Хост диагностики ingress
     * @param onEnqueued Вызывается после разбора и постановки запроса в очередь
     * @param webhook Запрос пришёл через обработчик доставок
     * @returns Промис ответа платформы
     */
    #runRequest(
        appType: TAppType | null,
        content: string | object | null,
        auth: TBotAuth,
        clientIp: string | undefined,
        onAckEarly?: (ack: IAckEarly) => void,
        ingressHost?: TraceHost,
        onEnqueued?: () => void,
        webhook = false,
    ): Promise<TRunResult> {
        const diagnostics = this.#appContext.diagnostics;
        if (!diagnostics) {
            return this.#runTurn(
                appType,
                content,
                auth,
                clientIp,
                onAckEarly,
                undefined,
                onEnqueued,
                webhook,
            );
        }
        const host = ingressHost ?? diagnostics.create(appType, 'parse');
        if (ingressHost) {
            diagnostics.stage(host, 'parse');
        }
        return diagnostics.inbound(host, () =>
            this.#runTurn(appType, content, auth, clientIp, onAckEarly, host, onEnqueued, webhook),
        );
    }

    /**
     * Синхронная часть {@link run}: разбор запроса адаптером и постановка в очередь
     * пользователя. Ошибки бросает синхронно — run() превращает их в отказ промиса.
     * @param appType Тип приложения
     * @param content Входные данные запроса
     * @param auth Авторизационный токен
     * @param clientIp IP-адрес клиента
     * @param onAckEarly Хук раннего подтверждения
     * @param host Хост
     * @param onEnqueued Вызывается после разбора и постановки запроса в очередь
     * @param webhook Запрос пришёл через обработчик доставок
     * @returns Промис ответа платформы
     */
    #runTurn(
        appType: TAppType | null,
        content: string | object | null,
        auth: TBotAuth,
        clientIp: string | undefined,
        onAckEarly?: (ack: IAckEarly) => void,
        host?: TraceHost,
        onEnqueued?: () => void,
        webhook = false,
    ): Promise<TRunResult> {
        if (!this.#botControllerClass) {
            const errMsg =
                'Не определен класс с логикой приложения. Укажите класс контроллера, передав его в метод initBotController';
            this.#appContext.logError(errMsg);
            throw new Error(errMsg);
        }
        // Приоритет у переданного содержимого: setContent() задан один раз (для
        // тестов), и значение _content, переживая запросы, не должно подменять
        // собой реальные вебхуки всех последующих запросов.
        const correctContent = this.#parseContent(content);
        if (!correctContent) {
            const msg = `${appType ? `Для платформы "${appType}"` : 'Пришёл некорректный запрос, в котором'} передано пустое содержимое, дальнейшая обработка невозможна.`;
            this.#appContext.logError(msg);
            throw new BotBadRequestError(msg);
        }
        const botController: BotController<TUserData, TPlatformState> =
            this.#$botController || new this.#botControllerClass(this.#appContext);
        if (this.#$botController) {
            botController.setAppContext(this.#appContext);
        }
        if (webhook && this.#appContext.database.adapter) {
            this.#dbWebhooks.add(botController);
        } else if (this.#$botController) {
            this.#dbWebhooks.delete(botController);
        }
        botController.appType =
            appType && appType !== T_AUTO ? appType : this.#getAppType(correctContent);
        const platformClass = botController.appType
            ? this.#appContext.platforms[botController.appType]
            : null;
        if (platformClass) {
            this.#restoreSourceInteger(platformClass, content, correctContent);
            if (host) {
                this.#appContext.diagnostics?.attach(botController, host);
            }
            botController.userToken ??= auth;
            if (clientIp) {
                botController.platformOptions.clientIp = clientIp;
            }
            // API-фасад платформы (controller.api): фабрику отдаёт сам адаптер
            // через контракт createApi() — ядро не знает о модулях платформ.
            // На голосовых платформах и адаптерах без createApi фасад — null.
            this.#initApiFacade(botController, platformClass);

            platformClass.updateTimeStart(botController);
            const diagnostics = this.#appContext.diagnostics;
            const res = diagnostics
                ? this.#parseQueryWithDiagnostics(
                      diagnostics,
                      host,
                      platformClass,
                      correctContent,
                      botController,
                  )
                : platformClass.setQueryData(correctContent, botController);
            if (isPromise(res)) {
                return this.#afterAsyncQueryData(
                    res,
                    botController,
                    platformClass,
                    onAckEarly,
                    onEnqueued,
                );
            }
            return this.#afterQueryData(res, botController, platformClass, onAckEarly, onEnqueued);
        }
        const msg =
            'Не удалось определить платформу, от которой пришел запрос. Дальнейшая обработка невозможна.';
        this.#appContext.logError(msg);
        throw new BotBadRequestError(msg);
    }

    /** Читает и вызывает метод адаптера внутри контекста разбора. */
    #parseQueryWithDiagnostics(
        diagnostics: Diagnostics,
        host: TraceHost | undefined,
        platformClass: IPlatformAdapter,
        content: NonNullable<TBotContent>,
        botController: BotController<TUserData, TPlatformState>,
    ): boolean | Promise<boolean> {
        return diagnostics.run(host, () => platformClass.setQueryData(content, botController));
    }

    /** Учитывает асинхронный разбор до постановки запроса в очередь. */
    #afterAsyncQueryData(
        parsed: Promise<boolean>,
        botController: BotController<TUserData, TPlatformState>,
        platformClass: IPlatformAdapter,
        onAckEarly?: (ack: IAckEarly) => void,
        onEnqueued?: () => void,
    ): Promise<TRunResult> {
        return this.#operations.track(
            parsed.then((ok) =>
                this.#afterQueryData(ok, botController, platformClass, onAckEarly, onEnqueued),
            ),
        );
    }

    /**
     * Продолжение {@link run} после разбора запроса адаптером.
     * @param parsed Результат `setQueryData`: `false` — адаптер не смог разобрать запрос
     * @param botController Контроллер запроса
     * @param platformClass Адаптер платформы
     * @param onAckEarly Хук раннего подтверждения
     * @param onEnqueued Вызывается после постановки в очередь или ошибки до неё
     * @returns Промис ответа платформы
     */
    #afterQueryData(
        parsed: boolean,
        botController: BotController<TUserData, TPlatformState>,
        platformClass: IPlatformAdapter,
        onAckEarly?: (ack: IAckEarly) => void,
        onEnqueued?: () => void,
    ): Promise<TRunResult> {
        try {
            if (!parsed) {
                const msg =
                    (botController.platformOptions.error as string) ||
                    `Адаптер платформы "${botController.appType}" не смог разобрать запрос.`;
                this.#appContext.logError(msg);
                throw new BotBadRequestError(msg);
            }
            if (botController.platformOptions.sendInInit) {
                return Promise.resolve(botController.platformOptions.sendInInit as TRunResult);
            }
            if (
                botController.platformOptions.eventHandlersOnly &&
                !this.#appContext.command.events.get(botController.eventType)?.length
            ) {
                return this.#runServiceEvent(botController);
            }
            // Раннее подтверждение разрешено адаптером для этого запроса — сообщаем
            // до постановки в очередь: ожидание очереди не задерживает ack. У sendInInit
            // приоритет: shortcut уже является ответом, подтверждать нечего.
            if (onAckEarly && botController.platformOptions.ackEarly) {
                onAckEarly(botController.platformOptions.ackEarly);
            }
            // Ключ вычисляется после setQueryData: адаптер уже заполнил chatId/threadId.
            const diagnostics = this.#appContext.diagnostics;
            if (diagnostics) {
                diagnostics.stage(diagnostics.sync(botController), 'queue');
            }
            const sessionKey = this.#getSessionKey(botController);
            const appType = botController.appType as string;
            this.#turnQueueUsed = true;
            let entry: IUserQueueEntry | null = null;
            if (sessionKey !== null && sessionKey !== '') {
                if (this.#turnQueue === this.#defaultTurnQueue) {
                    entry = this.#defaultTurnQueue.tryAcquire(appType, sessionKey, botController);
                }
                if (entry === null) {
                    return this.#enqueueTurn(botController, platformClass, appType, sessionKey);
                }
            }
            // Пользовательский conversationKey может перенастроить диагностику перед запуском.
            const turnDiagnostics = entry === null ? diagnostics : this.#appContext.diagnostics;
            const run =
                turnDiagnostics === null
                    ? this.#runAppCore(botController, platformClass, appType, entry, sessionKey)
                    : this.#runAppDiag(
                          turnDiagnostics,
                          botController,
                          platformClass,
                          appType,
                          entry,
                          sessionKey,
                      );
            if (entry !== null) {
                entry.run = run;
            }
            return run;
        } finally {
            onEnqueued?.();
        }
    }

    /**
     * Служебное событие без `addEvent`: подтверждается сразу, без middleware,
     * очереди, загрузки/сохранения userData и `getContent()`.
     *
     * Подписчики `onTurn` получают сокращённый turn
     * `beforeTurn → afterHandler(skipped) → afterResponse('ok') → afterSave(skipped)`:
     * так история сообщений видит правки (`message_edited`), а остальные
     * служебные события не стоят обращения к БД. `beforeTurn` здесь вызывается
     * без userData — событие не создаёт пользовательского turn'а.
     *
     * @param botController Контроллер служебного события
     * @returns `'ok'` после выполнения хуков
     */
    async #runServiceEvent(
        botController: BotController<TUserData, TPlatformState>,
    ): Promise<TRunResult> {
        const registry = this.#turnHooks;
        if (!registry?.hasHandlers) {
            return 'ok';
        }
        this.#operations.start();
        try {
            const hookRun = new TurnHookRun(
                registry,
                botController,
                botController.appType as string,
                this.#getSessionKey(botController),
                performance.now(),
            );
            const before = hookRun.beforeTurn();
            if (before) {
                await before;
            }
            const handler = hookRun.afterHandler(true);
            if (handler) {
                await handler;
            }
            const response = hookRun.afterResponse('ok');
            if (response) {
                await response;
            }
            const saved = hookRun.saved();
            if (saved) {
                await saved;
            }
            return 'ok';
        } finally {
            // Служебный turn тоже принятая операция: close() должен дождаться
            // его хуков, даже если они асинхронные.
            this.#operations.finish();
        }
    }

    /**
     * Ставит запрос в занятую или пользовательскую очередь. Режим и пределы считаются здесь:
     * голосовая поправка зависит от адаптера, а очередь остаётся заменяемой.
     * @param botController Контроллер запроса
     * @param platformClass Адаптер платформы
     * @param appType Тип платформы
     * @param sessionKey Ключ разговорной сессии (непустой)
     * @returns Промис ответа платформы
     */
    #enqueueTurn(
        botController: BotController<TUserData, TPlatformState>,
        platformClass: IPlatformAdapter,
        appType: TAppType,
        sessionKey: string,
    ): Promise<TRunResult> {
        const concurrency = this.#resolveTurnConcurrency();
        // Срок ответа читается один раз: голосовые адаптеры возвращают константу,
        // но повторный вызов в #getTurnWait — лишняя работа на каждом запросе.
        const responseTimeout = platformClass.getResponseTimeout?.() ?? null;
        const mode: TTurnConcurrencyMode = responseTimeout !== null ? 'wait' : concurrency.mode;
        const context = new TurnQueueContext(
            appType,
            sessionKey,
            mode,
            this.#getTurnWait(platformClass, botController, responseTimeout, concurrency.maxWait),
            concurrency.maxQueue,
            this.#appContext,
            platformClass,
            this.#appContext.diagnostics?.host(botController),
        );
        return this.#turnQueue.run(context, (release) => {
            const diagnostics = this.#appContext.diagnostics;
            if (diagnostics === null) {
                return this.#runAppCore(botController, platformClass, appType, release, sessionKey);
            }
            return this.#runAppDiag(
                diagnostics,
                botController,
                platformClass,
                appType,
                release,
                sessionKey,
            );
        });
    }

    /**
     * Конфигурация turnConcurrency с проверкой значений: опечатка в режиме,
     * неподходящее число или конфигурация не-объект не должны молча превращать
     * строгую очередь в режим по умолчанию — неверное значение заменяется
     * стандартным, о подмене предупреждаем один раз на объект конфигурации.
     * Читается только для занятого разговора: свободный идёт горячим путём
     * без разбора конфигурации.
     * @returns Режим и пределы, пригодные для очереди
     */
    #resolveTurnConcurrency(): TResolvedTurnConcurrency {
        const source: unknown = this.#appContext.appConfig.turnConcurrency;
        const resolved = this.#turnConcurrency;
        if (resolved !== null && resolved.source === source) {
            return resolved;
        }
        const problems: string[] = [];
        // Строку или число из JS/JSON-конфига прочитать нельзя: поля отсутствуют,
        // поэтому действуют стандартные значения. Но подмену не скрываем.
        const config = isTurnConcurrencyConfig(source) ? source : undefined;
        if (source !== undefined && source !== null && config === undefined) {
            problems.push(`turnConcurrency: ${describedConfigValue(source)}`);
        }
        const mode = resolveConcurrencyMode(
            config?.mode === undefined ? 'wait' : config.mode,
            problems,
        );
        const maxWait = resolveConcurrencyLimit(
            config?.maxWait,
            USER_QUEUE_MAX_WAIT,
            'maxWait',
            problems,
            // Верхняя граница — предел таймера Node: большее значение он заменяет на 1 мс.
            (value) => Number.isFinite(value) && value >= 0 && value <= MAX_SHUTDOWN_TIMEOUT_MS,
        );
        const maxQueue = resolveConcurrencyLimit(
            config?.maxQueue,
            USER_QUEUE_MAX_DEPTH,
            'maxQueue',
            problems,
            (value) => Number.isSafeInteger(value) && value >= 0,
        );
        if (problems.length > 0) {
            this.#appContext.logWarn(
                `Bot: неверная конфигурация turnConcurrency (${problems.join(', ')}) — ` +
                    'значение заменено стандартным. Режимы: wait, serial, drop, latest; ' +
                    `maxWait — число миллисекунд от 0 до ${MAX_SHUTDOWN_TIMEOUT_MS}, maxQueue — целое от 0 (по умолчанию ${USER_QUEUE_MAX_WAIT} и ${USER_QUEUE_MAX_DEPTH}).`,
            );
        }
        const next: TResolvedTurnConcurrency = { source, mode, maxWait, maxQueue };
        this.#turnConcurrency = next;
        return next;
    }

    /**
     * Сколько запрос ждёт предыдущий запрос того же разговора (режим `'wait'`).
     *
     * Без срока ответа у платформы — `turnConcurrency.maxWait`. Если платформа ждёт
     * ответ ограниченное время (`getResponseTimeout`, голосовые платформы), на ожидание
     * уходит не больше половины оставшегося времени: вторая половина остаётся на запрос.
     *
     * @param adapter Адаптер платформы запроса
     * @param controller Контроллер запроса (время начала обработки)
     * @param responseTimeout Срок ответа платформы (`getResponseTimeout`), уже прочитанный
     * @param configured Настроенный предел ожидания
     * @returns Предел ожидания, мс; `0` — не ждать
     */
    #getTurnWait(
        adapter: IPlatformAdapter,
        controller: BotController,
        responseTimeout: number | null,
        configured: number,
    ): number {
        if (responseTimeout === null) {
            return configured;
        }
        const remaining = responseTimeout - adapter.getProcessingTime(controller);
        return Math.max(0, Math.min(configured, remaining / 2));
    }

    /** Прямой run() с исходным JSON не проходит через WebhookDelivery. */
    #restoreSourceInteger(
        adapter: IPlatformAdapter,
        input: TBotContent,
        parsed: TBotContent,
    ): void {
        const source = input ?? this._content;
        if (typeof source !== 'string') {
            return;
        }
        const key = (adapter as IJsonSourceInteger)[JSON_SOURCE_INTEGER];
        if (key !== undefined) {
            restoreJsonInteger(parsed, source, key);
        }
    }

    #parseContent(input: TBotContent): TBotContent {
        const content = input ?? this._content;
        let parsed: TBotContent = content;
        if (content && typeof content === 'string') {
            try {
                parsed = JSON.parse(content);
            } catch {
                const msg = 'Передана невалидная JSON-строка. Убедитесь, что данные корректны.';
                this.#appContext.logError(msg);
                throw new BotBadRequestError(msg);
            }
        }
        // Платформы присылают JSON-объект; скаляр или массив — некорректный
        // запрос, ответ на него — 400. Пустое содержимое проверяется в run().
        if (parsed && (typeof parsed !== 'object' || Array.isArray(parsed))) {
            const msg = 'Тело запроса не является JSON-объектом. Убедитесь, что данные корректны.';
            this.#appContext.logError(msg);
            throw new BotBadRequestError(msg);
        }
        return parsed;
    }

    /**
     * Обрабатывает входящий webhook-запрос от поддерживаемой платформы (Telegram, VK,
     * Алиса и др.): определяет платформу по заголовкам или телу, передаёт запрос адаптеру
     * и отправляет ответ через `res`.
     *
     * @param req Объект входящего запроса (`IncomingMessage` или совместимый)
     * @param res Объект ответа (`ServerResponse` или совместимый)
     * @param responseCb Пользовательская отправка ответа. Если передан, callback обязан
     *   завершить ответ сам (`res.end()`); без callback это делает фреймворк.
     *
     * @example
     * ```ts
     * // Express: не подключайте express.json() — webhookHandle сам читает поток.
     * // Пакет express устанавливается отдельно: npm install express.
     * import express from 'express';
     * import { Bot } from 'umbot';
     *
     * const bot = new Bot();
     * const app = express();
     * app.post('/webhook', (req, res) => bot.webhookHandle(req, res));
     * app.listen(3000);
     * ```
     *
     * @example
     * ```ts
     * // Встроенный http-сервер Node.js
     * import { createServer } from 'node:http';
     * import { Bot } from 'umbot';
     *
     * const bot = new Bot();
     * const server = createServer((req, res) => {
     *     if (req.method === 'POST' && req.url === '/webhook') {
     *         bot.webhookHandle(req, res);
     *     } else {
     *         res.statusCode = 404;
     *         res.end();
     *     }
     * });
     * server.listen(3000);
     * ```
     *
     * @example
     * ```ts
     * // Свой ответ: responseCb сам завершает res.
     * import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
     * import { Bot, type IBotResponseState } from 'umbot';
     *
     * const bot = new Bot();
     * createServer((req, res) => {
     *     if (req.method !== 'POST' || req.url !== '/webhook') {
     *         res.statusCode = 404;
     *         res.end();
     *         return;
     *     }
     *     bot.webhookHandle(
     *         req,
     *         res,
     *         (_req: IncomingMessage, response: ServerResponse, state: IBotResponseState) => {
     *             if (state.statusCode === 200) {
     *                 return state.defaultSend(response, state);
     *             }
     *             response.statusCode = 200;
     *             response.end('Страница с ошибкой');
     *         },
     *     );
     * }).listen(3000);
     * ```
     */
    public webhookHandle(
        req: IncomingMessage,
        res: ServerResponse,
        responseCb?: TBotResponseCb,
    ): Promise<void> {
        return this.#webhooks.handle(req, res, responseCb);
    }

    /**
     * Обрабатывает входящее событие от серверлесс-платформы (например, Yandex Cloud Functions)
     * с предварительной проверкой подлинности запроса через `isCorrectQuery` соответствующей платформы.
     *
     * **Зачем это нужно:**
     * В отличие от {@link run}, метод принимает заголовки запроса и выполняет ту же проверку
     * webhook-токена/подписи, что и {@link webhookHandle}. Это защищает cloud-функцию от
     * поддельных запросов: если у платформы задан секрет вебхука, запрос без корректной
     * подписи будет отклонён со статусом 401 до выполнения какой-либо логики.
     *
     * **Когда использовать:**
     * - Приложение разворачивается как serverless-функция (Yandex Cloud Functions, AWS Lambda и т.п.),
     *   где нет нативных `IncomingMessage`/`ServerResponse` для {@link webhookHandle}.
     *
     * @param {string | Buffer | object | null} data - Тело запроса. Рекомендуется передавать сырую
     *        строку или `Buffer` (как пришло от платформы), чтобы проверка подписи (HMAC) считалась
     *        от исходных байтов. `Buffer` нужен, если serverless-платформа отдаёт тело в base64.
     * @param {Record<string, unknown>} [headers] - Заголовки запроса (для проверки подписи и авторизации).
     *        Регистр имён не важен: они приводятся к нижнему регистру (serverless-платформы
     *        передают заголовки как `X-Telegram-Bot-Api-Secret-Token`).
     * @param {string} [clientIp] - IP-адрес клиента (опционально, для middleware и логирования).
     * @param {IWebhookEventOptions} [options] - HTTP-метод и URL исходного запроса. Нужны для GET-challenge
     *        и платформ, которые различают маршруты по URL. Для POST ingress (`handleIngress`) включается
     *        автоматически, если его реализует хотя бы один адаптер: без опций запрос получает URL `/`.
     *        Без `options`, если платформа распознана и её адаптер реализует `handleIngress`,
     *        но ingress не принял запрос с URL `/`, вызов завершается ошибкой 500 — тихого
     *        перехода в JSON-путь без проверки подписи нет. С переданными `options`
     *        непринятый ingress запрос уходит в JSON-путь.
     * @returns {Promise<IWebhookEventResult>} Объект с HTTP-статусом, телом и заголовками ответа
     *          (заголовки задаёт ingress-хук, например для challenge).
     *
     * @remarks
     * Ранний ack, batch и `splitDelivery` в `webhookEvent` не выполняются: после возврата ответа
     * serverless-процесс может быть заморожен. Эти возможности доступны через {@link webhookHandle}.
     * Передавайте тело строкой или `Buffer`: подпись ingress считается по исходным байтам, а
     * `JSON.stringify` разобранного объекта может дать другие байты.
     *
     * @example
     * ```ts
     * import { Bot } from 'umbot';
     *
     * declare const bot: Bot;
     *
     * // Обработчик Yandex Cloud Function
     * export const handler = async (event: Record<string, unknown>) => {
     *     const requestContext = event.requestContext as { identity?: { sourceIp?: string } } | undefined;
     *     // Третий аргумент — IP клиента (нужен middleware ipFilter).
     *     // Четвёртый включает ingress: form-urlencoded (Slack interactions) и GET-challenge.
     *     const result = await bot.webhookEvent(
     *         event.body as string | Buffer,
     *         event.headers as Record<string, unknown>,
     *         requestContext?.identity?.sourceIp,
     *         { method: event.httpMethod as string, url: event.url as string },
     *     );
     *     return {
     *         statusCode: result.statusCode,
     *         // Заголовки ingress-ack (challenge) — из result.headers.
     *         headers: { 'Content-Type': 'application/json', ...result.headers },
     *         body: typeof result.body === 'string' ? result.body : JSON.stringify(result.body),
     *     };
     * };
     * ```
     */
    public webhookEvent(
        data: string | Buffer | object | null,
        headers: Record<string, unknown> = {},
        clientIp?: string,
        options?: IWebhookEventOptions,
    ): Promise<IWebhookEventResult> {
        return this.#webhooks.event(data, headers, clientIp, options);
    }

    /**
     * Запускает встроенный HTTP-сервер на указанном хосте и порте для приёма webhook-запросов
     * от поддерживаемых платформ. Сервер использует нативный `http.createServer`.
     * Кроме вебхуков он отвечает на `GET /health`: `200` и JSON
     * `{ "status": "ok", "timestamp": ... }` — маршрут подходит для балансировщика
     * и Kubernetes-пробы. Повторный `start()` закрывает предыдущий сервер этого бота.
     *
     * Метод возвращает экземпляр `http.Server`, что позволяет, например, корректно
     * остановить сервер или добавить обработчики событий (`'listening'`, `'error'` и т.д.).
     *
     * Если требуется интеграция с фреймворком (например, Express, Fastify и др.),
     * рекомендуется использовать {@link webhookHandle} как middleware-обработчик.
     *
     * @see webhookHandle
     *
     * @param {string} [hostname='localhost'] Имя хоста
     * @param {number} [port=3000] Порт
     * @param responseCb Пользовательская отправка ответа; заменяет стандартный ответ фреймворка
     * @returns {Server} Экземпляр http.Server для управления сервером
     * @throws {Error} Если начат close(): для нового запуска нужен новый Bot.
     *
     * @example
     * ```ts
     * // express устанавливается отдельно: npm install express.
     * import express from 'express';
     * import { Bot } from 'umbot';
     *
     * // Запуск встроенного сервера
     * const serverBot = new Bot();
     * serverBot.start('0.0.0.0', 8080);
     *
     * // Интеграция с Express (вместо встроенного сервера)
     * // webhookHandle сам читает тело запроса — не подключайте express.json().
     * const bot = new Bot();
     * const app = express();
     * app.post('/webhook', (req, res) => bot.webhookHandle(req, res));
     *
     * app.listen(3000, () => {
     *   console.log('Bot listening on port 3000');
     * });
     * ```
     * ```ts
     * // Пример с переопределением ответа
     * const bot = new Bot();
     * // В случае если вернулся статус отличный от 200, вернет содержимое какой-то страницы.
     * bot.start('0.0.0.0', 8080, (reg: IncomingMessage, _res: ServerResponse, state: IBotResponseState) => {
     *      if (state.statusCode === 200) {
     *          return state.defaultSend(_res, state);
     *      }
     *      _res.statusCode = 200;
     *      _res.end('Страница с ошибкой'); // Какое-то содержимое страницы
     * });
     * ```
     */
    public start(
        hostname: string = 'localhost',
        port: number = 3000,
        responseCb?: TBotResponseCb,
    ): Server {
        if (this.#operations.closing) {
            throw new Error('Bot закрывается: запуск HTTP-сервера запрещён. Создайте новый Bot.');
        }
        this.#webhookServer ??= new WebhookServer(
            this.#appContext,
            (req, res, cb) => this.webhookHandle(req, res, cb),
            this.#shutdownSignals,
        );
        return this.#webhookServer.start(hostname, port, responseCb);
    }

    /**
     * Запускает long polling: бот сам запрашивает обновления у платформ вместо
     * приёма вебхука. Публичный HTTPS-адрес и туннель (ngrok) не нужны — удобно для
     * локальной разработки и серверов без HTTPS.
     *
     * Polling работает на платформах, адаптер которых реализует `getUpdates`: Telegram,
     * VK и MAX. Алиса, Маруся, SmartApp и Viber присылают запросы только вебхуком.
     * Обновление проходит тот же конвейер, что и вебхук (middleware, команды, очередь
     * пользователя), кроме проверки подписи: оно получено от API по токену бота.
     * Обновления одной пачки выполняются параллельно, запросы одного пользователя — по очереди.
     *
     * У Telegram polling не работает, пока у бота зарегистрирован вебхук: удалите его
     * (`deleteWebhook`) или используйте для разработки другой токен. Для VK включите
     * Bots Long Poll API в настройках сообщества («Работа с API» → «Long Poll API») и
     * отметьте нужные типы событий.
     *
     * Можно совмещать с {@link start}: например, VK через вебхук, Telegram через polling.
     * Повторный вызов при запущенном polling возвращает тот же промис.
     *
     * @param options Параметры запуска: `platforms` — для каких платформ запустить polling
     *   (по умолчанию — все подключённые адаптеры с поддержкой polling).
     * @returns Промис, который выполняется, когда polling остановлен: {@link stopPolling},
     *   {@link close}, сигнал SIGINT/SIGTERM. Отклоняется, если ни один выбранный адаптер
     *   не поддерживает polling, начат close() или все платформы не смогли получать
     *   обновления (невалидный токен, занятый вебхук — причины в логе): полный отказ —
     *   не штатная остановка, и `.catch()` вызывающего обязан сработать.
     *
     * @example
     * ```ts
     * import { Bot } from 'umbot';
     * import { TelegramAdapter } from 'umbot/plugins';
     *
     * const bot = new Bot();
     * bot.use(new TelegramAdapter(process.env.TELEGRAM_TOKEN));
     * bot.addCommand('hello', ['привет'], (_text, ctx) => {
     *     ctx.text = 'Привет!';
     * });
     *
     * // Вместо bot.start(): вебхук и HTTPS не нужны
     * await bot.startPolling();
     *
     * // Только Telegram; остальные платформы — через вебхук
     * bot.start('0.0.0.0', 3000);
     * await bot.startPolling({ platforms: ['telegram'] });
     * ```
     */
    public startPolling(options: IPollingOptions = {}): Promise<void> {
        if (this.#operations.closing) {
            return Promise.reject(
                new Error('Bot закрывается: запуск long polling запрещён. Создайте новый Bot.'),
            );
        }
        this.#pollingRunner ??= new PollingRunner(
            this.#appContext,
            (appType, update, onDispatched) =>
                this.#runRequest(
                    appType,
                    update,
                    null,
                    undefined,
                    undefined,
                    undefined,
                    onDispatched,
                ),
            () => this.#shutdownSignals.ensure(),
        );
        return this.#pollingRunner.start(options);
    }

    /**
     * Останавливает long polling, запущенный {@link startPolling}: обрывает текущие
     * запросы за обновлениями и ждёт, пока обработаются уже полученные.
     * Без запущенного polling ничего не делает. {@link close} вызывает метод сам.
     * @returns Промис, выполненный после остановки всех циклов polling
     *
     * @example
     * ```ts
     * const polling = bot.startPolling();
     * // ...
     * await bot.stopPolling();
     * await polling; // уже выполнен
     * ```
     */
    public async stopPolling(): Promise<void> {
        await this.#pollingRunner?.stop();
    }

    /** Предел graceful shutdown в диапазоне таймера Node. */
    #shutdownTimeoutMs(): number {
        const configured = this.#appContext.appConfig.shutdownTimeoutMs;
        return Number.isInteger(configured) &&
            configured > 0 &&
            configured <= MAX_SHUTDOWN_TIMEOUT_MS
            ? configured
            : DEFAULT_SHUTDOWN_TIMEOUT_MS;
    }

    async #gracefulShutdown(): Promise<void> {
        if (this.#signalShutdownActive) {
            return;
        }
        this.#signalShutdownActive = true;
        const timeout = this.#shutdownTimeoutMs();
        const deadline = performance.now() + timeout;
        this.#shutdownSignals.armForceExit(timeout);
        let cleanupCompleted = false;

        try {
            try {
                try {
                    this.#appContext.log(
                        'Получен сигнал завершения. Выполняется graceful shutdown...',
                    );
                } finally {
                    await this.close();
                }
            } catch (error) {
                this.#appContext.logError('Ошибка при graceful shutdown:', { error });
            }
            cleanupCompleted = true;
            this.#appContext.log('Graceful shutdown завершён.');
        } finally {
            this.#signalShutdownActive = false;
            // Дескрипторы зависимостей получают только оставшееся время остановки.
            const remaining = Math.max(1, Math.ceil(deadline - performance.now()));
            // После успешной очистки принудительный выход нужен только против чужих
            // дескрипторов (код 0); при ошибке работа могла быть потеряна (код 1).
            this.#shutdownSignals.armForceExit(
                Math.min(remaining, GRACEFUL_FORCE_EXIT_TIMEOUT),
                cleanupCompleted ? 0 : 1,
            );
        }
    }

    /**
     * Подключается к БД заранее, не дожидаясь первого запроса: `connect()` DB-адаптера,
     * затем `ensureSchema()` со встроенными таблицами и `appConfig.dbTables` — тот же путь,
     * что ядро проходит на первом запросе. Нужен там, где входящих запросов нет: задачи cron,
     * скрипты миграции, рассылки из отдельного процесса. После него {@link close} закрывает БД,
     * а первый запрос не подключается повторно.
     *
     * @returns `true`, если подключение установлено (или уже было); `false`, если DB-адаптер
     *   не подключён, база недоступна или адаптер снят до завершения подключения.
     *
     * @example
     * ```ts
     * // Задача cron: напоминания без входящих запросов
     * if (await bot.connect()) {
     *     const reminders = new ReminderModel(bot.getAppContext());
     *     // ... работа с моделями, bot.send(...)
     * }
     * await bot.close(); // закрывает и подключение к БД
     * ```
     */
    public connect(): Promise<boolean> {
        return this.#appContext.databaseLifecycle.connect();
    }

    /**
     * Корректно завершает работу встроенного HTTP-сервера (если он был запущен через {@link start})
     * и long polling (если он был запущен через {@link startPolling}).
     * Приём новых запросов прекращается сразу; уже принятые запросы и доставки
     * дожидаются завершения, после чего освобождаются сетевые ресурсы, плагины
     * и соединение с БД.
     *
     * Порядок завершения:
     * 1. флаг закрытия устанавливается синхронно — новые внешние операции
     *    (входящие вебхуки, прямой `run()`) отклоняются сразу;
     * 2. сервер перестаёт принимать новые соединения (синхронно);
     * 3. останавливается long polling — обрываются запросы за обновлениями,
     *    уже полученная пачка обрабатывается до конца;
     * 4. дожидается принятых операций до пустого реестра: продолжения
     *    уже принятых доставок (остаток batch, очередь разговоров, acked-запросы
     *    с уже отправленным HTTP-ответом), включая async responseCb, завершаются до уничтожения их
     *    зависимостей;
     * 5. дожидается выполнения `destroy()` всех плагинов (транспорты закрывают
     *    соединения, сохраняют позицию). Ошибка `destroy()` логируется,
     *    но не отменяет завершение остальных. БД доступна до конца очистки плагинов;
     * 6. очищаются memory-сессии и закрывается БД (`destroy()` DB-адаптера).
     *
     * Асинхронный `destroy()` плагина, который никогда не завершится, удержит и `close()`:
     * программный вызов не ограничивает время очистки. При получении SIGTERM/SIGINT
     * общий предел очистки задаёт `appConfig.shutdownTimeoutMs`.
     *
     * Метод безопасен для повторного вызова: `destroy()` каждого плагина вызывается не более одного раза.
     *
     * @returns {Promise<void>} Завершается, когда сервер остановлен и все ресурсы освобождены.
     *
     * @example
     * ```ts
     * const bot = new Bot();
     * bot.start('localhost', 3000);
     *
     * // ... позже, при завершении приложения
     * await bot.close();
     * ```
     */
    public close(): Promise<void> {
        if (this.#closePromise) {
            if (!this.#signalShutdownActive) {
                this.#_shutdownSignals?.cancelForceExit();
            }
            return this.#closePromise;
        }
        this.#closePromise = this.#closeImpl().finally(() => this.#_shutdownSignals?.remove());
        return this.#closePromise;
    }

    async #closeImpl(): Promise<void> {
        // Флаг закрытия — синхронно, до любых await: входящие вебхуки и прямой
        // run() отказываются немедленно, пока идут остановка источников и дрейн.
        this.#operations.stopAccepting();
        // close() сервера внутри вызывает server.close() синхронно, до первого await:
        // сервер перестаёт принимать соединения сразу, даже если вызывающий не ждёт close().
        const serverClosed = this.#webhookServer?.close();
        await this.stopPolling();
        // Дожидаемся завершения активных запросов — иначе процесс может
        // завершиться до того, как сервер отпустит сокеты.
        await serverClosed;
        // Приём новых внешних операций закрыт — реестр пополняется только
        // продолжениями принятых (остаток batch, очередь разговоров). Дрейн до
        // пустого: снимок текущих промисов недостаточен, продолжения добавляются
        // позже (например, acked-запрос, чей HTTP-ответ уже отправлен, и события
        // batch, ещё не дошедшие до своей очереди).
        try {
            await this.#turnQueue.drain();
        } catch (error) {
            // Ошибка внешней очереди не должна оставлять бота незакрытым.
            this.#appContext.logError('Bot:close(): очередь не завершила drain.', { error });
        }
        await this.#operations.drain();
        // Реестры принадлежат этому Bot — очищаем всегда, а не только при
        // завершении процесса по сигналу. Общий кэш строк на сигнале чистит
        // clearCommands; при программном close() другие Bot в процессе не задеваются.
        try {
            this.#appContext.command.clearCommands(this.#signalShutdownActive);
            this.clearSteps();
        } catch (error) {
            const diagnostics = this.#appContext.diagnostics;
            diagnostics?.error(
                diagnostics.create(null, 'shutdown'),
                'shutdown',
                error,
                undefined,
                true,
            );
            this.#appContext.logError('Ошибка при graceful shutdown (cleanup):', { error });
        }
        await this.#appContext.ensureDiagnosticsIfCreatedFlush();
        // Провайдеры координации освобождаются до плагинов и закрытия БД:
        // внешняя реализация может пользоваться тем же DB-адаптером.
        await this.#destroyCoordination();
        this.#clearPlugins();
        // Дожидаемся запущенных destroy: transport может закрывать сокеты и
        // сохранять позицию — процесс не должен завершиться раньше. Ошибки
        // уже залогированы при запуске (см. #startPluginDestroy), здесь важно
        // дождаться каждого промиса, а не прервать ожидание по первому отказу.
        await Promise.allSettled(this.#pendingDestroys);
        for (const session of this.#memorySessions.values()) {
            session.clear();
        }
        this.#memorySessions.clear();
        await this.#appContext.close();
    }

    /**
     * Освобождает ресурсы провайдеров координации. Ошибка одного провайдера
     * не мешает закрыть второй и сам Bot.
     */
    async #destroyCoordination(): Promise<void> {
        for (const provider of [this.#turnQueue, this.#webhooks]) {
            if (provider.destroy === undefined) {
                continue;
            }
            try {
                const destroyed = provider.destroy();
                if (isPromise(destroyed)) {
                    await destroyed;
                }
            } catch (error) {
                this.#appContext.logError(
                    'Bot:close(): провайдер координации не освободил ресурсы.',
                    { error },
                );
            }
        }
    }

    /**
     * Подписывает на безопасные диагностические события.
     *
     * События приходят, только если диагностика включена конфигурацией:
     * `bot.setAppConfig({ diagnostics: { enabled: true } })`. Подписка сама сбор
     * не включает; без `enabled: true` при подписке один раз пишется предупреждение
     * в лог. Асинхронный обработчик учитывается в `close()`.
     *
     * @param handler Обработчик безопасного события
     * @returns Идемпотентная функция отписки
     *
     * @example
     * ```ts
     * const off = bot.onDiagnostic((event) => console.log(event.name));
     * // ...
     * off();
     * ```
     */
    public onDiagnostic(
        handler: (event: ISafeDiagnosticEvent) => void | Promise<void>,
    ): () => void {
        return this.#appContext.ensureDiagnostics().subscribe(handler);
    }

    /**
     * Подписывает на ошибки, не заменяя стандартную обработку ответа.
     *
     * Как и остальные диагностические подписки, работает при включённой диагностике
     * (`diagnostics.enabled: true`); подписка на выключенную диагностику один раз
     * предупреждает в лог. Отчёт содержит `safeError` — безопасное для
     * внешних систем представление; оригинал ошибки доступен только доверенному коду.
     *
     * @param handler Обработчик отчёта об ошибке
     * @returns Идемпотентная функция отписки
     *
     * @example
     * ```ts
     * const off = bot.onError((report) => console.error(report.safeError));
     * // ...
     * off();
     * ```
     */
    public onError(handler: (report: IErrorReport) => void | Promise<void>): () => void {
        return this.#appContext.ensureDiagnostics().onError(handler);
    }

    /**
     * Подписывает на запросы, превысившие порог длительности.
     *
     * Работает при включённой диагностике (`diagnostics.enabled: true`). Порог задаёт
     * `diagnostics.slowRequestMs` (по умолчанию 2000 мс, `0` отключает). При подписке
     * на выключенную диагностику один раз пишется предупреждение в лог.
     *
     * @param handler Получатель отчёта: время, стадии и контекст запроса
     * @returns Идемпотентная функция отписки
     *
     * @example
     * ```ts
     * const off = bot.onSlowRequest((report) => console.log(report.totalMs));
     * // ...
     * off();
     * ```
     */
    public onSlowRequest(handler: (report: ISlowReport) => void | Promise<void>): () => void {
        return this.#appContext.ensureDiagnostics().onSlow(handler);
    }

    /**
     * Подписывает на стадии обработки запроса (turn).
     *
     * Middleware работает только до бизнес-логики: код после `await next()` не
     * видит результат handler'а, сформированный ответ и сохранение состояния.
     * Хуки дают явные стадии `beforeTurn`, `afterHandler`, `afterResponse` и
     * `afterSave`, не меняя семантику `next`. Порядок стадий и гарантии каждой
     * описаны в {@link ITurnHooks}.
     *
     * Хуки выполняются последовательно в порядке регистрации. Синхронный хук не
     * создаёт промис; асинхронный дожидается завершения. Ошибка хука логируется
     * и не влияет на ответ пользователю; медленный хук задерживает завершение
     * turn, поэтому тяжёлую работу выносите в фон.
     *
     * Состав подписок фиксируется на входе turn: подписка/отписка во время
     * обработки применяется к следующим запросам, а начатый turn завершает
     * все стадии тем же набором.
     *
     * @param hooks Стадии turn; каждая необязательна
     * @returns Идемпотентная функция отписки
     *
     * @example
     * ```ts
     * const off = bot.onTurn({
     *     afterHandler: (ctx) => {
     *         if (ctx.outcome === 'ok') {
     *             console.log(`Обработано за ${ctx.durationMs.toFixed(1)} мс`);
     *         }
     *     },
     * });
     * ```
     */
    public onTurn(hooks: ITurnHooks): () => void {
        const registry = (this.#turnHooks ??= new TurnHooks(this.#appContext));
        const remove = registry.add(hooks);
        return () => {
            remove();
            // Последняя отписка возвращает горячий путь к одной проверке на null.
            if (registry.size === 0 && this.#turnHooks === registry) {
                this.#turnHooks = null;
            }
        };
    }

    /**
     * Регистрирует проверку после выбора команды, до callback и `action()`.
     * Только `true` разрешает запуск; отказ или ошибка завершают обработку без fallback.
     * Синхронная проверка не создаёт промис. Состав проверок фиксируется при запуске цепочки.
     * @param handler Проверка команды; может заполнить ответ при отказе
     * @param platform Необязательное ограничение подписки одной платформой
     * @returns Идемпотентная отписка; `clearUse()` также удаляет все проверки
     * @example
     * ```ts
     * const off = bot.beforeCommand((ctx, name) => {
     *     if (name === 'admin' && !ctx.userData.isAdmin) {
     *         ctx.text = 'Недостаточно прав.';
     *         return false;
     *     }
     *     return true;
     * });
     * ```
     */
    public beforeCommand(handler: TBeforeCommandCb, platform?: TAppType): () => void {
        return this.#appContext.addCommandGuard(handler, platform);
    }

    /**
     * Отправка текста пользователю
     * Этот метод используется для активных рассылок — когда голосовой навык или чат-бот инициирует диалог первым (например, уведомление).
     * Метод делегирует отправку соответствующему адаптеру платформы.
     *
     * Если платформа не умеет начинать диалог сама, вернётся `false`.
     *
     * Метод адресует личный диалог: тему (`threadId`) контроллера текущего запроса он не наследует.
     * Отправка в конкретный чат или тему — {@link Bot.sendTo}.
     * @param userId ID пользователя, которому нужно отправить сообщение
     * @param controllerOrText Текст, сообщение `{ text, tts?, buttons? }` ({@link ISendMessage}) или контроллер —
     *   для карточек, звуков и всего, что не умещается в сообщение
     * @param platform Платформа, на которую необходимо отправить запрос
     * @returns {Promise<unknown>} `'ok'` у встроенных чат-платформ (формат зависит от адаптера) либо `false`:
     * платформа отклонила отправку (ошибка API, сеть, таймаут — причина в логе), не зарегистрирована
     * или не поддерживает проактивную отправку
     *
     * @example
     * ```ts
     * import { Bot } from 'umbot';
     * import { T_TELEGRAM } from 'umbot/plugins';
     *
     * const bot = new Bot();
     * // Проактивное сообщение в Telegram (без входящего запроса)
     * const result = await bot.send('123456789', 'Привет! Это рассылка.', T_TELEGRAM);
     * if (result === false) {
     *     // не доставлено: пользователь заблокировал бота, неверный id, сбой сети
     * }
     *
     * // С кнопками — без сборки контроллера
     * await bot.send('123456789', { text: 'Комната готова', buttons: ['Открыть'] }, T_TELEGRAM);
     * ```
     */
    public send(
        userId: string | number,
        controllerOrText: BotController | string | ISendMessage,
        platform: TAppType,
    ): Promise<unknown | boolean> {
        return this.#outboundSender.send(userId, controllerOrText, platform);
    }

    /**
     * Рассылка одного сообщения многим пользователям через {@link send}. Темп задаёт лимит
     * адаптера (`sendLimit`: Telegram — 30 сообщений в секунду, VK — 20, MAX — 30; опция
     * адаптера `send_rate_limit`), поэтому рассылка не упирается в ошибки 429 / «Too many
     * requests». Отправки идут в несколько потоков, ответы на входящие запросы очередь не ждут.
     *
     * Сообщение — строка, {@link ISendMessage} (`{ text, buttons }`) или фабрика
     * `(userId) => сообщение | контроллер` — для текста под получателя, карточек и звуков.
     * Контроллер создавайте в фабрике заново: один контроллер нельзя отправлять параллельно.
     *
     * @param userIds Получатели
     * @param message Текст или фабрика сообщения
     * @param platform Платформа
     * @param options `onResult(userId, ok)` — вызывается после каждой отправки (прогресс,
     *   отметка в БД); ошибка в нём пишется в лог и рассылку не прерывает
     * @returns Кому доставлено (`sent`) и кому нет (`failed`); порядок внутри списков не гарантирован
     *
     * @example
     * ```ts
     * const { sent, failed } = await bot.broadcast(subscriberIds, (userId) => {
     *     const ctx = new BaseBotController(bot.getAppContext());
     *     ctx.text = 'Новый выпуск уже доступен';
     *     ctx.buttons.addBtn('Открыть', 'https://example.com/news');
     *     return ctx;
     * }, T_TELEGRAM);
     * console.log(`Доставлено ${sent.length} из ${subscriberIds.length}`);
     * ```
     */
    public broadcast(
        userIds: readonly (string | number)[],
        message:
            | string
            | ISendMessage
            | ((userId: string | number) => BotController | string | ISendMessage),
        platform: TAppType,
        options: IBroadcastOptions = {},
    ): Promise<IBroadcastResult> {
        return this.#outboundSender.broadcast(userIds, message, platform, options);
    }

    /**
     * Отправка сообщения по адресу: в конкретный чат/группу/тред или в личный диалог.
     *
     * В отличие от {@link send}, который адресует только пользователя, метод выражает
     * полный адрес ({@link IMessageDestination}) и возвращает {@link IMessageRef} — ссылку
     * на доставленное сообщение, с которой работают {@link Bot.editMessage},
     * {@link Bot.deleteMessage} и {@link Bot.replyTo}. Ref — плоский сериализуемый объект:
     * его можно сохранить в `userData` и использовать после перезапуска.
     *
     * @param destinationOrController Адрес: `platform` обязательно, далее `chatId` (чат/группа),
     *   `userId` (личный диалог) или оба; `threadId` — для тредов. Контроллер текущего
     *   запроса тоже подходит — адрес берётся из него (чат диалога, не отправитель)
     * @param controllerOrText Текст, сообщение `{ text, tts?, buttons? }` ({@link ISendMessage})
     *   или контроллер — для карточек, звуков и всего, что не умещается в сообщение
     * @param options `replyTo` — сообщение, на которое нужно ответить (адаптеры платформ
     *   с поддержкой reply проставят цитирование)
     * @returns Ссылка на доставленное сообщение; `null`, если адаптер не подключён,
     *   платформа отклонила отправку (причина в логе) или адаптер не вернул идентификатор
     *   сообщения (не реализовал `getSentMessageId`)
     *
     * @example
     * ```ts
     * // Напоминание в конкретный чат с сохранением ссылки для будущего edit
     * const ref = await bot.sendTo(
     *     { platform: 'telegram', chatId: reminder.chatId },
     *     { text: 'Через час встреча', buttons: ['Перенести'] },
     * );
     * if (ref) {
     *     ctx.userData.reminderRef = ref;
     * }
     *
     * // Отправка в чат текущего диалога — контроллер как адрес
     * await bot.sendTo(ctx, 'Считаю…');
     * ```
     */
    public sendTo(
        destinationOrController: IMessageDestination | BotController,
        controllerOrText: BotController | string | ISendMessage,
        options: ISendToOptions = {},
    ): Promise<IMessageRef | null> {
        return this.#outboundSender.sendTo(destinationOrController, controllerOrText, options);
    }

    /**
     * Ответ с цитированием на ранее доставленное сообщение — сахар над
     * {@link Bot.sendTo} с опцией `replyTo`. Поддерживается Telegram (`reply_parameters`),
     * VK (`reply_to`/`forward`) и MAX (`link`); на платформе без нативного reply (Viber)
     * сообщение уходит без цитирования, адаптер один раз предупреждает в лог.
     *
     * @param ref Ссылка на сообщение, на которое отвечаем
     * @param controllerOrText Текст, сообщение или контроллер
     * @returns Ссылка на доставленное сообщение (см. {@link Bot.sendTo})
     *
     * @example
     * ```ts
     * await bot.replyTo(savedRef, 'Выполнил задачу из этого сообщения');
     * ```
     */
    public replyTo(
        ref: IMessageRef,
        controllerOrText: BotController | string | ISendMessage,
    ): Promise<IMessageRef | null> {
        return this.#outboundSender.replyTo(ref, controllerOrText);
    }

    /**
     * Изменяет ранее доставленное сообщение (Telegram `editMessageText`, VK `messages.edit`,
     * MAX edit — у адаптеров, реализовавших capability `editMessage`). Адрес берётся из
     * {@link IMessageRef}, новое содержимое — из сообщения или контроллера.
     *
     * Неподдерживающая платформа получает исключение `BotUnsupportedError` —
     * молчаливого успеха нет. `null` возвращается, когда платформа попыталась, но не смогла
     * (отказ API, сеть) — попытка и отказ записываются в лог.
     *
     * @param ref Ссылка на сообщение (сохраните результат {@link Bot.sendTo} или возьмите
     *   `controller.messageRef` для сообщения текущего запроса)
     * @param controllerOrText Новый текст, сообщение или контроллер
     * @returns Ссылка на изменённое сообщение; `null`, если платформа не смогла
     *
     * @example
     * ```ts
     * bot.addEvent('callback', async (ctx) => {
     *     if (ctx.messageRef) {
     *         await bot.editMessage(ctx.messageRef, { text: 'Готово' });
     *     }
     * });
     * ```
     */
    public editMessage(
        ref: IMessageRef,
        controllerOrText: BotController | string | ISendMessage,
    ): Promise<IMessageRef | null> {
        return this.#outboundSender.editMessage(ref, controllerOrText);
    }

    /**
     * Удаляет ранее доставленное сообщение (Telegram `deleteMessage`, VK `messages.delete`,
     * MAX delete — у адаптеров, реализовавших capability `deleteMessage`).
     *
     * Неподдерживающая платформа получает исключение `BotUnsupportedError`.
     *
     * @param ref Ссылка на сообщение
     * @returns `true`, если платформа подтвердила удаление; `false` — сообщение уже
     *   удалено или платформа отказала
     *
     * @example
     * ```ts
     * bot.addCommand('cleanup', ['убрать'], async (_, ctx) => {
     *     if (ctx.messageRef) {
     *         await bot.deleteMessage(ctx.messageRef);
     *     }
     * });
     * ```
     */
    public deleteMessage(ref: IMessageRef): Promise<boolean> {
        return this.#outboundSender.deleteMessage(ref);
    }

    /**
     * Отправляет сообщение, видимое только получателю, — Slack-style ephemeral
     * (Discord interaction followup с флагом `EPHEMERAL`; Telegram с Bot API
     * 10.2 — текст и inline-клавиатура, поле `ephemeral_message_parameters`
     * появилось в 10.3). Операция для платформ
     * с нативной скрытостью: адаптер реализует capability `sendEphemeral`
     * (см. `IPlatformAdapter`). Получатель — пользователь (`userId` в приоритете
     * адреса), чат и тред остаются контекстом канала, в котором сообщение видно
     * только ему.
     *
     * Платформа без capability получает исключение `BotUnsupportedError`:
     * скрытый ответ сознательно НЕ заменяется публичным сообщением — молчаливая
     * деградация видимости была бы утечкой. Если публичная отправка допустима,
     * вызовите {@link Bot.sendTo} сами.
     *
     * Скрытый ответ на текущий запрос (в теле вебхука) — флаг
     * `controller.platformOptions.ephemeral = true`: его читают в `getContent`
     * адаптеры с capability; на платформе без неё ядро предупреждает в логе,
     * а ответ уходит публично — синхронный ответ платформе обязателен.
     *
     * @param destinationOrController Адрес (`platform` обязательно, далее `userId`
     *   и/или `chatId`, `threadId` для тредов) или контроллер текущего запроса —
     *   адрес берётся из него
     * @param controllerOrText Текст, сообщение `{ text, tts?, buttons? }`
     *   ({@link ISendMessage}) или контроллер
     * @returns Ответ адаптера; `false` — платформа отклонила отправку
     *
     * @example
     * ```ts
     * // Проактивное скрытое сообщение автору запроса в общем канале
     * await bot.ephemeral(ctx, 'Ваш секретный код: 42');
     *
     * // Скрытый ответ на текущий запрос (через тело вебхука)
     * bot.addCommand('secret', ['секрет'], (_, ctx) => {
     *     ctx.platformOptions.ephemeral = true;
     *     ctx.text = 'Это видите только вы';
     * });
     * ```
     */
    public ephemeral(
        destinationOrController: IMessageDestination | BotController,
        controllerOrText: BotController | string | ISendMessage,
    ): Promise<unknown | boolean> {
        return this.#outboundSender.ephemeral(destinationOrController, controllerOrText);
    }

    /**
     * Показывает индикатор «печатает» в чате (Telegram `sendChatAction`, VK
     * `messages.setActivity`, MAX `/chats/{id}/actions` — у адаптеров, реализовавших
     * capability `sendTyping`).
     *
     * Метод не бросает: `false` означает «платформа не умеет или отказала» —
     * несущественный эффект не должен ломать ответ. Действие индикатора
     * недолговечно (~5 с у Telegram): для долгой подготовки показывайте его
     * периодически или используйте {@link Bot.streaming}, который обновляет
     * индикатор сам. Чтобы ядро показывало «печатает» само на каждом запросе,
     * включите `autoTyping` в конфигурации.
     *
     * @param destinationOrController Адрес (`platform` обязательно, далее `chatId`/`userId`)
     *   или контроллер текущего запроса — адрес берётся из него
     * @returns `true`, если платформа показала индикатор
     *
     * @example
     * ```ts
     * bot.addCommand('weather', ['погода'], async (_, ctx) => {
     *     await bot.typing(ctx); // адрес текущего диалога
     *     ctx.text = await weatherService.slowForecast(ctx.userId);
     * });
     * ```
     */
    public typing(destinationOrController: IMessageDestination | BotController): Promise<boolean> {
        return this.#outboundSender.typing(destinationOrController);
    }

    /**
     * Создаёт обновляемый ответ: один обновляемый пост + правки вместо потока
     * отдельных сообщений. `append`/`update` копят текст в буфере, платформа
     * видит его не чаще `updateIntervalMs` (по умолчанию 2000 мс); `finish()`
     * доставляет последний текст и возвращает {@link IMessageRef}, если у
     * сообщения есть ID. Если финальный текст длиннее лимита платформы и адаптер
     * сообщает `getMessageTextLimit()`, `finish()` делит его на несколько
     * сообщений. Потоку можно передать `AbortSignal`: после отмены новые эффекты
     * не выполняются, «печатает» гаснет.
     *
     * На чат-платформе без capability `editMessage` (например, Viber) включается
     * buffered fallback: текст копится и уходит в `finish()` одним или несколькими
     * сообщениями по лимиту; индикатор «печатает» работает, если у адаптера есть
     * `sendTyping`. В голосовом обработчике используйте `bot.streaming(ctx)` и
     * дождитесь `finish()`: текст попадёт в текущий ответ, результат метода — `null`.
     * Отказ финальной доставки `finish()` бросает `BotPlatformError`.
     *
     * @param destinationOrController Адрес (`platform` обязательно, далее `chatId`/`userId`)
     *   или контроллер текущего запроса
     * @param options Темп правок, «печатает» и сигнал отмены
     * @returns Движок потока: `append(chunk)`, `update(text)`, `finish()`, `stop()`
     *
     * @example
     * ```ts
     * bot.addCommand('ask', ['спроси'], async (_, ctx) => {
     *     const stream = bot.streaming(ctx); // адрес текущего диалога
     *     for await (const chunk of llm.chat(ctx.userCommand)) {
     *         stream.append(chunk);
     *     }
     *     await stream.finish();
     * });
     * ```
     */
    public streaming(
        destinationOrController: IMessageDestination | BotController,
        options?: IStreamingReplyOptions,
    ): StreamingReply {
        return this.#outboundSender.streaming(destinationOrController, options);
    }
}
