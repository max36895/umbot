import type { IErrorReport, ISafeDiagnosticEvent, ISlowReport } from './utils/diagnostics/types';
import type { Diagnostics, TraceHost } from './utils/diagnostics/Diagnostics';
import { WebhookClientSignal } from './utils/WebhookClientSignal';
import { routeIngress } from './utils/IngressRouter';
import { createAckContext, type IAckContext } from './utils/AckContext';
import { IAppConfig, IAppParam, TAppType, EMetric, TAppMode } from './interfaces/IAppContext';
import {
    IAddFormOptions,
    IAckEarly,
    IBotResponseState,
    IBroadcastOptions,
    IBroadcastResult,
    IButtonAction,
    IDatabaseAdapter,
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
    ISplitDeliveryResult,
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
import { DeliveryDedup } from './utils/DeliveryDedup';
import type {
    ICoordinationProviders,
    IDeliveryDedup,
    IDeliveryHandle,
    ITurnQueue,
    TDeliveryAcceptance,
} from './interfaces/ICoordination';
import {
    USER_QUEUE_MAX_DEPTH,
    USER_QUEUE_MAX_WAIT,
    UserQueues,
    type IUserQueueEntry,
} from './utils/UserQueues';
import { TurnQueueContext } from './utils/TurnQueueContext';
import { PollingRunner } from './utils/PollingRunner';
import { BotBadRequestError } from './utils/errors';
import { WebhookServer } from './utils/WebhookServer';
import { ShutdownSignals } from './utils/ShutdownSignals';
import { FormWizard } from './utils/FormWizard';
import { MenuFactory } from './utils/menu';
import { ActionFactory } from './utils/actions';
import { OutboundSender } from './utils/outbound';
import { StreamingReply, type IStreamingReplyOptions } from './utils/StreamingReply';
import {
    MAX_REQUEST_SIZE,
    defaultSend,
    getBearerToken,
    readRequestData,
    send,
    normalizeWebhookHeaders,
    type IRequestData,
} from './utils/http';
import { IncomingMessage, ServerResponse, type IncomingHttpHeaders, type Server } from 'node:http';
import type { BotController, IControllerApi, IPlatformData, IUserData } from '../controller';
import { AppContext, T_AUTO } from './AppContext';
import {
    HELP_INTENT_NAME,
    HELP_INTENT_SLOTS,
    WELCOME_INTENT_NAME,
    WELCOME_INTENT_SLOTS,
} from './constants';
import { UsersData, DB_TABLES_SCHEMA } from '../models';
import { ILogger } from './interfaces/ILogger';
import { Text } from '../utils/standard/Text';
import { isPromise } from '../utils/isPromise';
import { keysCount } from '../utils/standard/util';
import { TurnHooks, TurnHookRun } from './utils/TurnHooks';
import type { ITurnHooks } from './interfaces/ITurnHooks';
import type { INlu } from '../components/nlu/interfaces/INlu';
import { NluContext } from './utils/NluContext';
import type { TBeforeCommandCb } from './interfaces/ICommandGuard';

const DEFAULT_HELP_INTENT_NAME = HELP_INTENT_NAME;
const DEFAULT_HELP_INTENT_SLOTS = HELP_INTENT_SLOTS;
const DEFAULT_WELCOME_INTENT_NAME = WELCOME_INTENT_NAME;
const DEFAULT_WELCOME_INTENT_SLOTS = WELCOME_INTENT_SLOTS;
// Ошибка NLU-провайдера при массовых запросах повторяется каждый turn:
// после первой записи в лог сообщаем о ней не чаще раза в минуту.
const NLU_FAILURE_LOG_INTERVAL_MS = 60_000;

interface IBatchDelivery {
    diagnosticHost: TraceHost | undefined;
    req: IncomingMessage;
    res: ServerResponse;
    responseCb: TBotResponseCb | undefined;
    appType: string;
    adapter: IPlatformAdapter;
    auth: TBotAuth;
    clientIp: string | undefined;
    startTimer: number;
    deadlineMs: number | null;
    receiptMs: number;
    split: unknown[] | ISplitDeliveryResult;
    clientAbort: () => AbortSignal;
}

/** Состояние одной принятой HTTP-доставки; не разделяется между запросами. */
interface IWebhookExchange {
    req: IncomingMessage;
    res: ServerResponse;
    responseCb: TBotResponseCb | undefined;
    appType: string | null;
    adapter: IPlatformAdapter | undefined;
    query: TBotContent;
    receiptMs: number;
    startTimer: number;
    delivery: IDeliveryHandle | null;
    serverError: boolean;
    queryParsed: boolean;
    acked: boolean;
    ackContext: IAckContext | null;
}

/**
 * Тип для класса контроллера приложения
 */
export type TBotControllerClass<
    TUserData extends IUserData = IUserData,
    TPlatformState extends IPlatformData = IPlatformData,
> = new (appContext: AppContext) => BotController<TUserData, TPlatformState>;

/**
 * Результат обработки входящего события серверлесс-платформы (например, Yandex Cloud Functions).
 * Содержит HTTP-статус и тело ответа, которые нужно вернуть из cloud-функции.
 */
export interface IWebhookEventResult {
    /**
     * HTTP-статус ответа (200, 400, 401, 404, 500).
     */
    statusCode: number;
    /**
     * Тело ответа платформы или `null`, если ответ отсутствует.
     */
    body: TRunResult | null;
    /**
     * Заголовки ответа, если их задал ingress-хук (`IIngressAck.headers`):
     * например, `Content-Type` для challenge-ответа.
     */
    headers?: Record<string, string>;
}

/**
 * Опции `webhookEvent` для serverless-события с HTTP-метаданными.
 *
 * Передача объекта включает ingress-путь: `handleIngress` адаптеров получает
 * метод, URL, заголовки и исходные байты тела. Без опций `webhookEvent`
 * разбирает тело как JSON.
 *
 * @example
 * ```ts
 * declare const bot: Bot;
 *
 * const event = {
 *     body: 'payload=%7B%22message%22%3A%7B%22text%22%3A%22hi%22%7D%7D',
 *     headers: { 'content-type': 'application/x-www-form-urlencoded' },
 *     httpMethod: 'POST',
 *     url: '/webhook',
 * };
 * const result = await bot.webhookEvent(event.body, event.headers, '203.0.113.10', {
 *     method: event.httpMethod,
 *     url: event.url,
 * });
 * ```
 */
export interface IWebhookEventOptions {
    /** HTTP-метод исходного запроса; по умолчанию `POST` */
    method?: string;
    /** URL исходного запроса с query-строкой; по умолчанию `/` */
    url?: string;
}

/** Итог ingress для webhookEvent: готовый ответ или продолжение pipeline. */
type TWebhookEventIngressResult =
    { response: IWebhookEventResult } | { ingress: Awaited<ReturnType<typeof routeIngress>> };

/**
 * Максимальная длина пользовательской команды, урезанная до 7000 символов
 * (лимит Viber — максимум среди поддерживаемых платформ). Защита от ReDoS:
 * без обрезки текст любой длины попадает в `.test()` регулярных выражений.
 * Бизнес-логика по-прежнему видит полный текст в `originalUserCommand`.
 */
const MAX_USER_COMMAND_LENGTH = 7000;

/** Минимальная пауза перед повторным подключением к недоступной БД, мс. */
const DB_RETRY_MIN_DELAY = 5000;
/** Максимальная пауза перед повторным подключением к недоступной БД, мс. */
const DB_RETRY_MAX_DELAY = 60000;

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
 * Storage-состояние запроса (см. `Bot.#initRequestState`).
 */
interface IRequestState {
    /** Данные хранятся в локальном хранилище платформы */
    isLocalStorage: boolean;
    /** Пользователь новый; `null` — БД не ответила, сохранять ответ нельзя */
    isNewUser: boolean | null;
    /** Хранилище сессии в памяти процесса; `null` — сессия в памяти не используется */
    memoryStore: MemorySessionStorage<IUserData> | null;
    /** Ключ в хранилище сессии — id пользователя */
    memoryKey: string | null;
}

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

interface IAppConnectStatus {
    isConnecting: boolean;
    status?: Promise<boolean> | boolean;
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
 * Мультиплатформенный фреймворк для разработки голосовых навыков и чат-ботов. Он даёт единую бизнес-логику для всех платформ и одинаково эффективен, даже если вы работаете только с одной.
 *
 * **`Bot` — главный класс**, управляющий всем жизненным циклом приложения:
 *  - регистрацией платформ (Алиса, Telegram, VK, Маруся, Max и др.);
 *  - обработкой входящих запросов;
 *  - маршрутизацией команд;
 *  - middleware;
 *  - работой с базой данных;
 *  - логированием
 *  - метриками.
 *
 * Фреймворк построен на **адаптерах** — каждый адаптер отвечает за преобразование
 * специфичного для платформы запроса в унифицированный `BotController`, который
 * содержит всю информацию о пользователе, текст команды, NLU, состояние и методы ответа
 * (кнопки, карточки, TTS). Вы пишете **один код**, а фреймворк доставляет его
 * на все поддерживаемые платформы.
 *
 * ## 📖 КРАТКОЕ РУКОВОДСТВО
 *
 * 1. **Создайте приложение:** `const bot = new Bot();`
 * 2. **Настройте токены:** `bot.setAppConfig({ tokens: { telegram: {token: '...'}} });`
 * 3. **Добавьте логику при необходимости:** `bot.initBotController(MyController);`
 * 4. **Добавьте команды:** `bot.addCommand('start', ['старт'], handler);`
 * 5. **Запустите:** `bot.start();`
 *
 * ## 🎯 Ключевые возможности
 * - ✅ **Поддержка множества платформ** через подключаемые адаптеры (Алиса, Telegram, VK, Маруся и др.)
 * - ✅ **Единая логика** для голосовых навыков и ботов
 * - ✅ **Мощная система команд и интентов** с поддержкой регулярных выражений
 * - ✅ **Управление состоянием диалога** (шаги) и пользовательскими данными
 * - ✅ **Встроенная работа с БД** (MongoDB через плагины)
 * - ✅ **Middleware и плагины** для расширения функциональности
 * - ✅ **Гибкая настройка** (режимы разработки/продакшена, защита от ReDoS, кастомные резолверы команд)
 * - ✅ **Логирование и метрики** для отладки и мониторинга
 *
 * ## 🚀 БЫСТРЫЙ СТАРТ
 * Создание простого Telegram бота
 * ```ts
 * import { Bot } from 'umbot';
 * import { botPlatforms } from 'umbot/plugins';
 *
 * // 1. Создаем бота для Telegram
 * const bot = new Bot();
 *
 * // 2. Настраиваем токен (рекомендуется через .env файл)
 * bot.setAppConfig({
 *   env: './.env'
 * });
 *
 * // 3. Говорим приложению, что нужно поддерживать только платформы для чат-ботов
 * bot.use(botPlatforms);
 *
 * // 4. Добавляем команды
 * bot.addCommand('help', ['помощь', 'справка'], (cmd, controller) => {
 *   controller.text = 'Я могу:\n• Приветствовать\n• Помогать\n• И многое другое!';
 * });
 *
 * // 5. Запускаем сервер
 * bot.start('localhost', 3000);
 *
 * // 6. Настройте webhook в Telegram: https://api.telegram.org/bot{YOUR_TOKEN}/setWebhook?url=https://ваш-домен/webhook
 * ```
 *
 * Создание простого приложения со своим контроллером:
 * ```ts
 * const bot = new Bot();
 * bot.setPlatformParams({
 *   intents: [{
 *     name: 'greeting',
 *     slots: ['привет', 'здравствуй']
 *   }]
 * });
 *
 * class MyController extends BotController {
 *   public action(intentName: string | null): void {
 *     if (intentName === 'greeting') {
 *       this.text = 'Привет! Я ваш помощник 🤖';
 *       this.buttons
 *         .addBtn('Помощь')
 *         .addBtn('Настройки');
 *     }
 *   }
 * }
 *
 * bot.initBotController(MyController);
 * ```
 * Использование с базой данных:
 * ```ts
 * import { Bot } from 'umbot'
 * import { MongoAdapter } from 'umbot/plugins'
 * const bot = new Bot();
 * bot.use(new MongoAdapter({
 *     host: 'localhost',
 *     database: 'bot_db',
 *     user: 'user',
 *     pass: 'password'
 *   }));
 * ```
 * Параметры типов позволяют написать типобезопасный бот без `as any`:
 * ```ts
 * import { Bot, IUserData, IPlatformData } from 'umbot';
 *
 * interface MyUserData extends IUserData { name?: string; age?: number }
 * interface MyPlatformState extends IPlatformData { cartCount?: number }
 *
 * const bot = new Bot<MyUserData, MyPlatformState>();
 * bot.addCommand('view', [], (_, ctx) => {
 *     ctx.userData.name = 'Bob';        // ✅ типизировано
 *     ctx.state!.cartCount = 5;         // ✅ типизировано
 *     ctx.userData.foo = 1;             // ✅ допустимо: у IUserData есть индексная сигнатура [key: string]: unknown
 *     ctx.userData.count += 1;          // ❌ TS error: unknown нельзя использовать в арифметике без приведения типа
 * });
 * ```
 *
 * @template TUserData - Тип пользовательских данных, по умолчанию {@link IUserData}.
 * @template TPlatformState - Тип данных в локальном хранилище платформы, по умолчанию {@link IPlatformData}.
 * @see BotController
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
            this.#_shutdownSignals = new ShutdownSignals(() => void this.#gracefulShutdown());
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
    // Чтобы не повторять подключение к базе.
    readonly #appConnectStatus: IAppConnectStatus = {
        isConnecting: false,
    };

    /**
     * Момент (мс), до которого после неудачного подключения к БД новая попытка
     * не делается, и текущая пауза между попытками.
     *
     * Попытка подключения к недоступной базе занимает секунды (у MongoAdapter ~6 с),
     * а у платформ жёсткий лимит на ответ (у Алисы 3 с). Поэтому во время паузы
     * запросы обрабатываются сразу без БД, а не ждут очередного таймаута.
     */
    #dbRetryAt = 0;
    #dbRetryDelay = 0;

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
     * платформы за них не платят. Вложенность (платформа → userId), а не
     * склеенный ключ `platform:userId`: склейка на каждом запросе строила бы
     * ConsString, и V8 считал бы её хэш через runtime.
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
    #turnQueue: ITurnQueue;

    /**
     * Фабрики API-фасада по адаптеру: одна на адаптер, а не новое замыкание
     * на каждый запрос.
     */
    readonly #apiFactories = new Map<
        IPlatformAdapter,
        (controller: BotController) => IControllerApi | null
    >();

    /**
     * Дедупликация доставок вебхуков. По умолчанию — in-memory `DeliveryDedup`,
     * заменяется через {@link Bot.setCoordination}.
     */
    #deliveryDedup: IDeliveryDedup;

    /**
     * Координация уже использовалась запросом: замена провайдеров после этого
     * потеряла бы задачи и соединения, поэтому `setCoordination` её отклоняет.
     */
    #coordinationUsed = false;

    /**
     * Регистрирует операцию в реестре close(). Запись удаляется после
     * завершения — набор не растёт на длинных сессиях. Промису сразу
     * навешиваются оба обработчика: производный промис никогда не отклоняется,
     * unhandled rejection из реестра исключён.
     */
    #track<T>(promise: Promise<T>): Promise<T> {
        this.#operations.add(promise);
        promise.then(
            () => this.#operations.delete(promise),
            () => this.#operations.delete(promise),
        );
        return promise;
    }

    /**
     * Флаг закрытия: устанавливается синхронно в начале `close()`, до любых await.
     * Новые внешние операции (входящие вебхуки, прямой `run()`) отклоняются
     * немедленно; продолжения уже принятых (остаток batch, очередь разговоров)
     * выполняются до конца.
     */
    #closing = false;
    #closePromise: Promise<void> | null = null;
    #activeOperations = 0;
    #onOperationsDrained: (() => void) | null = null;

    /**
     * Готовый обработчик завершения операции: один на Bot, чтобы не создавать
     * замыкание на каждый запрос.
     */
    readonly #finishOperationBound = (): void => this.#finishOperation();

    /**
     * Принятые доставки вебхуков и асинхронный разбор: close() дожидается
     * реестра до пустого перед уничтожением плагинов и БД — иначе acked-запрос,
     * чей HTTP-ответ уже отправлен, продолжал бы работу по уничтоженным
     * зависимостям. Записи удаляются после завершения операции.
     */
    readonly #operations = new Set<Promise<unknown>>();
    readonly #webhookResponses = new WeakSet<ServerResponse>();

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
     * import { Bot } from 'umbot';
     * import { T_ALISA, T_TELEGRAM, T_VK } from 'umbot/plugins';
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
        this.#deliveryDedup = new DeliveryDedup(this.#appContext);
        this.#turnQueue = this.#createDefaultQueue();
        this.#defaultAppType = type || T_AUTO;
    }

    /**
     * Явно устанавливает тип платформы для всего приложения. Стоит использовать в крайнем случае
     * @param {TAppType | 'auto'} appType - Тип платформы или 'auto' для автоматического определения
     *
     * @example
     * ```ts
     * const bot = new Bot();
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
     * Задает режим работы с регулярными выражениями.
     * При значении auto, регулярные выражения будут группироваться в группу, благодаря чему уменьшается время обработки. Логика начинает отрабатывать после того, как добавили более 300 команд с регулярными выражениями.
     * При значении no-group, группировка регулярных выражений производиться не будет, из-за чего каждое регулярное выражение будет обрабатываться отдельно. Указывать данное значение стоит в том случае, если вы получаете сильную деградацию при обработке групп.
     * При значении group, все регулярные выражения будут добавляться в группу. Перед использованием данного значения, перепроверьте производительность, так как при группировке определенных регулярных выражений, производительность может быть ниже.
     * @param {TCommandGroupMode} mode - Определяет режим работы с регулярными выражениями.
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
     * Позволяет установить свою реализацию для логирования
     * @param {ILogger | null} logger - Экземпляр логгера или null для отключения
     * @returns {this} Текущий экземпляр Bot для цепочки вызовов
     *
     * @example
     * ```ts
     * bot.setLogger({ error: (msg, meta) => console.error(msg, meta) });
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
     *   - Если элемент — RegExp → проверяется как регулярное выражение (`.test(text)`).
     *   - При `isPattern = true` строковые слоты компилируются в одно объединённое
     *     регулярное выражение с флагом `ium`.
     *   - Если ВСЕ элементы `slots` — готовые `RegExp`, `isPattern` для строк
     *     не применяется (строк нет): каждый элемент обрабатывается по своему типу.
     * @param {ICommandParam['cb']} cb - Обработчик команды. Принимает:
     *   - `text` — нормализованный текст пользователя (`userCommand`: нижний регистр, обрезка;
     *     исходный текст доступен в `controller.originalUserCommand`);
     *   - `controller` — экземпляр `BotController` для формирования ответа (кнопки, текст, шаги, данные и т.д.);
     *
     *   Поддерживает `async`.
     * @param {boolean} isPattern - Если `true` и в `slots` **нет RegExp**, все строки преобразуются в регулярные выражения.
     *                   ⚠️ Используйте с осторожностью: возможен ReDoS. Все RegExp проверяются на уязвимости.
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
     * > ⚠️ Это **глобальная операция**: все сценарии станут недоступны.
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
     * > 💡 Обработчик получает полный `BotController`, как и в командах:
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
     * {@link startForm} — в `ctx.userData.__formctx_<formName>`; после заполнения или отмены
     * формы поля получают значение `null` (не удаляются: Алиса очищает поле
     * `user_state_update` только значением `null`).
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
     * - ключи `userData` — `__formdata_<formName>` (ответы) и `__formctx_<formName>` (контекст)
     *
     * Не создавайте свои команды, шаги или поля `userData` с такими префиксами —
     * они будут перезаписаны или удалены при `removeForm`.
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
     *   должны сериализоваться в JSON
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
     * @remarks
     * Сравнение идёт по префиксу `__form_<formName>_`. Осторожно: если у вас
     * есть формы `user` и `user_2`, вызов `removeForm('user')` также удалит
     * шаги формы `user_2` (её имя начинается с `__form_user_`).
     * Чтобы избежать этого, выбирайте `formName` с уникальным суффиксом,
     * не являющимся префиксом другой формы (например, `signup` vs `signupV2`).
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
     * > ⚠️ Это **глобальная операция**: все сценарии станут недоступны.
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
     * > ⚠️ Это **глобальная операция**: все адаптеры, middleware и хуки `onTurn` станут недоступны.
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
        return this;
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
     * - 'strict_prod': строгая проверка безопасности — любая RegExp с потенциальным ReDoS отклоняется с ошибкой
     *
     * ⚠️ ВАЖНО: В продакшене всегда используйте 'strict_prod' для защиты от атак через регулярные выражения.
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
     * > 🔒 **Безопасность**: никогда не храните секреты (пароли, токены, API-ключи) прямо в коде.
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
     * (Redis, БД, общий сервис). Готовых реализаций в пакете нет — контракт
     * описан в документации, реализации делаются отдельными проектами.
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
     * declare const bot: Bot;
     * declare const deliveryDedup: IDeliveryDedup;
     * declare const turnQueue: ITurnQueue;
     *
     * bot.setCoordination({ deliveryDedup, turnQueue });
     * bot.setCoordination(null); // вернуться к встроенным in-memory реализациям
     * ```
     */
    public setCoordination(providers: ICoordinationProviders | null): this {
        if (this.#closing || this.#coordinationUsed) {
            throw new Error(
                'Bot.setCoordination(): провайдеры задаются до первого запроса — ' +
                    'замена во время работы потеряет ожидающие задачи и соединения.',
            );
        }
        if (providers === null) {
            this.#deliveryDedup = new DeliveryDedup(this.#appContext);
            this.#turnQueue = this.#createDefaultQueue();
            return this;
        }
        if (providers.deliveryDedup !== undefined) {
            this.#deliveryDedup = providers.deliveryDedup ?? new DeliveryDedup(this.#appContext);
        }
        if (providers.turnQueue !== undefined) {
            this.#turnQueue = providers.turnQueue ?? this.#createDefaultQueue();
        }
        return this;
    }

    /**
     * Возвращает контекст приложения — центральный объект для расширенной настройки фреймворка.
     *
     * **Когда использовать:**
     * - Замена HTTP-клиента: `bot.getAppContext().httpClient = customFetch`
     * - Доступ к зарегистрированным адаптерам: `bot.getAppContext().platforms`
     * - Настройка метрик и логирования
     *
     * **Пример:**
     * ```ts
     * // Добавление таймаутов к запросам
     * const customFetch: THttpClient = async (url, init) => {
     *   const controller = new AbortController();
     *   const timeout = setTimeout(() => controller.abort(), 5000);
     *   return fetch(url, { ...init, signal: controller.signal });
     * };
     *
     * bot.getAppContext().httpClient = customFetch;
     * ```
     *
     * ⚠️ Важно: Не модифицируйте внутренние поля контекста напрямую (например, commands, steps). Используйте публичные методы addCommand(), addStep().
     *
     * @returns {AppContext} Контекст приложения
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
     * @param {IAppParam} params - Параметры платформы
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
    public setPlatformParams(params: IAppParam): this {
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
     * > 💡 **Рекомендация**: основную бизнес-логику размещайте в командах (`addCommand`) и шагах (`addStep`),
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
     * Устанавливает контент запроса.
     * Задаёт входящие данные запроса, которые обработает {@link run}.
     * Не рекомендуется использовать напрямую, использовать только в крайнем случае, либо для тестов
     *
     * @param {TBotContent} content - Контент запроса
     *
     * @example
     * ```ts
     * // Установка текстового сообщения
     * bot.setContent('Привет!');
     *
     * // Установка JSON-данных
     * bot.setContent({
     *   request: {
     *     command: 'привет',
     *     original_utterance: 'Привет, мир!'
     *   }
     * });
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
     * Синхронный провайдер применяется сразу — прежний путь без промисов.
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
     * остаётся прежним. Поздний ответ провайдера после таймаута игнорируется,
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
        const timeoutMs = typeof configured === 'number' && configured > 0 ? configured : 0;
        return new Promise<void>((resolve) => {
            let settled = false;
            let timer: ReturnType<typeof setTimeout> | null = null;
            const settle = (): void => {
                settled = true;
                if (timer !== null) {
                    clearTimeout(timer);
                    timer = null;
                }
            };
            if (timeoutMs > 0) {
                timer = setTimeout(() => {
                    if (settled) {
                        return;
                    }
                    settle();
                    try {
                        context.abort();
                        this.#reportNluFailure('timeout', undefined, timeoutMs);
                    } finally {
                        // Turn обязан завершиться, даже если логгер или abort бросили:
                        // иначе ожидание NLU повиснет навсегда.
                        resolve();
                    }
                }, timeoutMs);
                timer.unref();
            }
            pending.then(
                (nlu) => {
                    if (settled) {
                        return;
                    }
                    settle();
                    try {
                        if (nlu === null || typeof nlu !== 'object') {
                            this.#reportNluFailure(
                                'error',
                                new Error('провайдер вернул не INlu'),
                                timeoutMs,
                            );
                            return;
                        }
                        botController.nlu.setNlu(nlu, true);
                    } catch (error) {
                        this.#reportNluFailure('error', error, timeoutMs);
                    } finally {
                        resolve();
                    }
                },
                (error: unknown) => {
                    if (settled) {
                        return;
                    }
                    settle();
                    try {
                        this.#reportNluFailure('error', error, timeoutMs);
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

    async #getDbAdapter(dbAdapter: IDatabaseAdapter): Promise<IDatabaseAdapter | undefined> {
        if (this.#appContext.database.isSendConnect) {
            return dbAdapter;
        }
        if (this.#appConnectStatus.isConnecting) {
            // Ошибку подключения логирует запрос, который его начал; здесь reject
            // означает только «базы нет», а не 500 для параллельного запроса.
            const connected = await Promise.resolve(this.#appConnectStatus.status).catch(
                () => false,
            );
            return connected ? dbAdapter : undefined;
        }
        if (Date.now() < this.#dbRetryAt) {
            return undefined;
        }
        this.#appConnectStatus.isConnecting = true;
        let connected = false;
        try {
            // Параллельные запросы ждут этот же промис: к базе они пойдут только
            // после подключения И подготовки схемы (иначе SQL-адаптер получил бы
            // запрос к ещё не созданной таблице).
            const attempt = this.#connectAndPrepare(dbAdapter);
            this.#appConnectStatus.status = attempt;
            connected = await attempt;
        } catch (e) {
            this.#appContext.logError(
                `Bot:#getDbAdapter(): Ошибка при подключении к базе данных: ${(e as Error).message}`,
                { error: e },
            );
        } finally {
            this.#appConnectStatus.isConnecting = false;
        }
        this.#appContext.database.isSendConnect = connected;
        if (connected) {
            this.#dbRetryAt = 0;
            this.#dbRetryDelay = 0;
            return dbAdapter;
        }
        // Пауза растёт от 5 с до 60 с, пока база недоступна.
        this.#dbRetryDelay = Math.min(
            this.#dbRetryDelay ? this.#dbRetryDelay * 2 : DB_RETRY_MIN_DELAY,
            DB_RETRY_MAX_DELAY,
        );
        this.#dbRetryAt = Date.now() + this.#dbRetryDelay;
        this.#appContext.logError(
            `Bot:#getDbAdapter(): Не удалось подключиться к базе данных. Запросы обрабатываются без БД ` +
                `(userData не загружается и не сохраняется), следующая попытка подключения — через ` +
                `${this.#dbRetryDelay / 1000} с.`,
        );
        return undefined;
    }

    /**
     * Подключается к базе и после успешного подключения готовит схему
     * (`ensureSchema`: таблицы, индексы). Сбой подготовки схемы не отменяет
     * подключение — ошибка пишется в лог.
     * @param dbAdapter DB-адаптер
     * @returns true, если подключение установлено
     */
    async #connectAndPrepare(dbAdapter: IDatabaseAdapter): Promise<boolean> {
        const connectResult = dbAdapter.connect();
        const connected = isPromise(connectResult) ? await connectResult : connectResult;
        if (connected && dbAdapter.ensureSchema) {
            try {
                const appTables = this.#appContext.appConfig.dbTables;
                const prepared = dbAdapter.ensureSchema(
                    appTables.length ? [...DB_TABLES_SCHEMA, ...appTables] : DB_TABLES_SCHEMA,
                );
                if (!(isPromise(prepared) ? await prepared : prepared)) {
                    this.#appContext.logError(
                        'Bot:#getDbAdapter(): DB-адаптер не смог подготовить схему (ensureSchema вернул false). ' +
                            'Проверьте права пользователя БД на создание таблиц и индексов.',
                    );
                }
            } catch (e) {
                this.#appContext.logError(
                    `Bot:#getDbAdapter(): Ошибка при подготовке схемы базы данных: ${(e as Error).message}`,
                    { error: e },
                );
            }
        }
        return connected;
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
        userData?: UsersData,
        localStateData?: unknown,
        storageKey?: string | null,
    ): boolean | null | Promise<boolean | null> {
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
        userData: UsersData,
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
        const res = await userData.where(query, true);
        if (res?.status) {
            userData.init(this.#appContext.database.adapter?.getValue(res) ?? null);
            botController.userData = userData.data as TUserData;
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
     * Личные диалоги и голосовые платформы: ключ прежнего формата (`userId`),
     * поэтому старые записи БД и memory-сессий читаются без миграции. Группы и
     * треды: пара «пользователь + чат» (`userId_chatId[_threadId]`) — состояние
     * одного человека в разных чатах независимо, а настоящий `userId` контроллера
     * не меняется. Склейка выполняется только когда chatId отличается от userId:
     * числовые идентификаторы платформ не содержат '_', конфликтов форматов нет.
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
            return null;
        }
        const chatId = botController.chatId;
        if (chatId !== null && chatId !== undefined && chatId !== '') {
            // Личный чат с id одного типа — без преобразований.
            if (chatId === userId) {
                return typeof userId === 'string' ? userId : String(userId);
            }
            // Разнотипные id (число и строка) в личном чате: сравниваем строки,
            // а не повторяем String() в массиве и join.
            const userKey = typeof userId === 'string' ? userId : String(userId);
            const chatKey = typeof chatId === 'string' ? chatId : String(chatId);
            if (chatKey !== userKey) {
                const threadId = botController.threadId;
                if (threadId === null || threadId === undefined) {
                    return userKey + '_' + chatKey;
                }
                return (
                    userKey +
                    '_' +
                    chatKey +
                    '_' +
                    (typeof threadId === 'string' ? threadId : String(threadId))
                );
            }
            return userKey;
        }
        return typeof userId === 'string' ? userId : String(userId);
    }

    /**
     * Подготовка storage-состояния запроса: localStorage платформы или БД.
     *
     * Включает диагностику конфигурации (isLocalStorage без поддержки
     * платформы) с дедуплицированным предупреждением (выводится один раз
     * на платформу) и начальную загрузку
     * userData. Вынесено из `#runAppCore` для читаемости горячего метода.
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
        userData: UsersData | undefined,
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
                    return { isLocalStorage, isNewUser: true, memoryStore, memoryKey };
                });
            }
            botController.userData = this.#acceptLocalStateData(localStateData, platformClass);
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
            return { isLocalStorage, isNewUser, memoryStore, memoryKey };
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
        this.#activeOperations++;
        // Хуки фиксируются на входе turn: подписка во время обработки начнёт
        // работать со следующего запроса, а отписка не оборвёт текущий.
        const registry = this.#turnHooks;
        const hookRun =
            registry === null || !registry.hasHandlers
                ? null
                : new TurnHookRun(registry, botController, appType, sessionKey, performance.now());
        try {
            const userData = this.#appContext.database.adapter
                ? await this.#prepareUserModel(platformClass)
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
            const { isLocalStorage, isNewUser, memoryStore, memoryKey } = isPromise(stateRes)
                ? await stateRes
                : stateRes;

            const beforeHooks = hookRun?.beforeTurn();
            if (beforeHooks) {
                await beforeHooks;
            }
            const middleware = this.#prepareMiddleware(botController, platformClass, appType);
            const shouldProceed = isPromise(middleware) ? await middleware : middleware;

            let content: string | object = '';
            let turnError: unknown;
            try {
                content = await this.#executeTurn(
                    botController,
                    platformClass,
                    shouldProceed,
                    hookRun,
                );
            } catch (error) {
                turnError = error;
            }

            const saveError = await this.#persistTurn(
                botController,
                appType,
                userData,
                isNewUser,
                isLocalStorage,
                storageKey,
                memoryStore,
                memoryKey,
                hookRun,
            );
            // Ошибка сохранения в finally перекрывала ошибку turn — сохраняем порядок.
            if (saveError !== undefined) {
                throw saveError;
            }
            if (turnError !== undefined) {
                throw turnError;
            }

            if (botController.platformOptions.error) {
                this.#appContext.logError(botController.platformOptions.error);
            }
            onCompleted?.(shouldProceed);
            if (this.#$botController) {
                this._clearState(botController);
            }
            return content;
        } finally {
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
            this.#finishOperation();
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
     * @returns Ответ платформы
     */
    async #executeTurn(
        botController: BotController<TUserData, TPlatformState>,
        platformClass: IPlatformAdapter,
        shouldProceed: boolean,
        hookRun: TurnHookRun | null,
    ): Promise<string | object> {
        let afterHandlerDone = false;
        try {
            if (shouldProceed) {
                this.#setOldIntentName(botController);
                const res = botController.run();
                if (res) {
                    await res;
                }
                // isVoice читаем с уже полученного адаптера, а не через
                // platforms[appType] — так нет лишнего lookup'а.
                if (botController.tts === null && platformClass.isVoice) {
                    botController.tts = botController.text;
                }
            }
            const handlerHooks = hookRun?.afterHandler(
                !shouldProceed || this.#appContext.wasCommandBlocked(botController),
            );
            if (handlerHooks) {
                await handlerHooks;
            }
            afterHandlerDone = true;
            // Ответ собирается всегда, даже если middleware прервал обработку:
            // getContent() адаптера оформит выставленный middleware текст
            // в валидный для платформы ответ.
            const contentRes = this.#getPlatformContent(botController, platformClass);
            const content = isPromise(contentRes)
                ? await (contentRes as Promise<string | object>)
                : contentRes;
            const responseHooks = hookRun?.afterResponse(content);
            if (responseHooks) {
                await responseHooks;
            }
            return content;
        } catch (error) {
            // До завершения handler'а стадия afterHandler ещё не вызывалась:
            // ошибка принадлежит ей. После — упало формирование ответа.
            const failedHooks = hookRun?.failed(afterHandlerDone, error);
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
     * @param isNewUser `true` — запись создаётся, `null` — БД не ответила
     * @param isLocalStorage Состояние хранится в localStorage платформы
     * @param storageKey Ключ записи в БД
     * @param memoryStore Сессия в памяти (если используется)
     * @param memoryKey Ключ сессии в памяти
     * @param hookRun Хуки текущего turn; `null`, если их нет
     * @returns Ошибку сохранения либо `undefined` при успехе
     */
    async #persistTurn(
        botController: BotController<TUserData, TPlatformState>,
        appType: TAppType,
        userData: UsersData | undefined,
        isNewUser: boolean | null,
        isLocalStorage: boolean,
        storageKey: string | null,
        memoryStore: MemorySessionStorage<IUserData> | null,
        memoryKey: string | null,
        hookRun: TurnHookRun | null,
    ): Promise<unknown> {
        let saveError: unknown;
        try {
            if (memoryStore && memoryKey !== null) {
                this.#saveMemorySession(memoryStore, memoryKey, botController.userData);
            } else {
                const saved = this.#saveUserData(
                    botController,
                    appType,
                    userData,
                    isNewUser,
                    isLocalStorage,
                    storageKey,
                );
                if (saved) {
                    await saved;
                }
            }
        } catch (error) {
            saveError = error;
            hookRun?.saveFailed(error);
        }
        const saveHooks = hookRun?.saved();
        if (saveHooks) {
            await saveHooks;
        }
        return saveError;
    }

    /**
     * Запуск запроса с диагностикой: тонкая обёртка над {@link #runAppCore}.
     *
     * `finish` вызывается из ядра после ответа адаптера, но до освобождения
     * очереди и счётчика close(), поэтому порядок завершения диагностики
     * совпадает с прежним. `detach` выполняется после завершения ядра.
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

    /** Готовит модель только для подключённого DB-адаптера. */
    async #prepareUserModel(platform: IPlatformAdapter): Promise<UsersData | undefined> {
        const adapter = await this.#getDbAdapter(this.#appContext.database.adapter!);
        if (!adapter) {
            return undefined;
        }
        const model = new UsersData(this.#appContext);
        model.platform = platform.platformName;
        return model;
    }

    /** Подготавливает контроллер к middleware, сохраняя синхронный путь без подписок. */
    #prepareMiddleware(
        controller: BotController<TUserData, TPlatformState>,
        platform: IPlatformAdapter,
        appType: TAppType,
    ): boolean | Promise<boolean> {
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
    ): boolean | Promise<boolean> {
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
     * обработку (слот очереди получен), — до middleware и логики. Запросы в
     * 'drop'/'latest' и shortcut-ответы сюда не доходят, и индикатор честно
     * не показывается. Вынесено из `#runAppCore`: горячий метод держит под лимитом
     * сложности, а ветка включается один конфигом.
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
     * @param key Ключ сессии — id пользователя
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
     * При использовании localStorage и отсутствии DB-адаптера сохранение пропускается.
     * @param botController Контроллер с данными текущего запроса
     * @param appType Платформа запроса
     * @param userData Экземпляр модели для работы с данными пользователя
     * @param isNewUser true, если пользователь новый (ещё не записан в БД); null — данные
     *   не загрузились, и сохранение пустых userData затёрло бы или задублировало запись
     * @param isLocalStorage true, если данные хранятся в локальном хранилище платформы
     * @param storageKey Ключ записи в БД (разговорная сессия, экранированная адаптером)
     * @returns Промис записи в БД; `undefined`, если сохранять нечего
     */
    #saveUserData(
        botController: BotController<TUserData, TPlatformState>,
        appType: TAppType,
        userData: UsersData | undefined,
        isNewUser: boolean | null,
        isLocalStorage: boolean,
        storageKey: string | null,
    ): Promise<void> | undefined {
        if (!userData && !isLocalStorage && botController.thisIntentName !== null) {
            this.#warnNoStatePersistence(appType);
        }
        if (
            !userData ||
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
                  this.#storeUserData(botController, userData, isNewUser, storageKey),
              )
            : this.#storeUserData(botController, userData, isNewUser, storageKey);
    }

    /**
     * Записывает userData в БД (часть {@link #saveUserData}): insert для нового
     * пользователя, update — для существующего. Ошибка БД пишется в лог.
     * @param botController Контроллер с данными текущего запроса
     * @param userData Модель пользователя
     * @param isNewUser true, если пользователь новый
     * @param storageKey Ключ записи в БД: разговорная сессия, экранированная адаптером
     */
    async #storeUserData(
        botController: BotController<TUserData, TPlatformState>,
        userData: UsersData,
        isNewUser: boolean,
        storageKey: string | null,
    ): Promise<void> {
        userData.userId = storageKey;
        userData.data = botController.userData;
        const userId = botController.userId;
        if (isNewUser) {
            await userData.save(true).catch((e) => {
                this.#appContext.diagnostics?.error(
                    this.#appContext.diagnostics.host(botController),
                    'persist',
                    e,
                    undefined,
                    true,
                );
                this.#appContext.logError(
                    `Bot:run(): Произошла ошибка при сохранении данных для нового пользователя "${userId}". Текст ошибки: ${e.message}`,
                    { error: e },
                );
            });
        } else {
            await userData.update().catch((e) => {
                this.#appContext.diagnostics?.error(
                    this.#appContext.diagnostics.host(botController),
                    'persist',
                    e,
                    undefined,
                    true,
                );
                this.#appContext.logError(
                    `Bot:run(): Произошла ошибка при сохранении данных для пользователя: "${userId}". Текст ошибки: ${e.message}`,
                    { error: e },
                );
            });
        }
    }

    /**
     * Переводит текст ответа через слот `plugins.i18n` для любого контроллера.
     *
     * Слот — часть конвейера ответа: применяется после handler'а и до
     * `getContent()`, поэтому адаптер и `MessageHistory` видят уже переведённый
     * текст. Функция слота и объект с `getData` поддерживаются одинаково.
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
     * @param botController Контроллер текущего запроса
     * @returns Количество значимых полей в userData
     */
    #applyOldIntentName(botController: BotController<TUserData, TPlatformState>): number {
        let userDataLength = keysCount(botController.userData);
        if (botController.thisIntentName !== null) {
            if (botController.state && userDataLength === 0) {
                botController.state.oldIntentName = botController.thisIntentName;
            } else {
                botController.userData.oldIntentName = botController.thisIntentName;
            }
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
     * @returns Ответ платформы (или промис, если адаптер асинхронный)
     */
    #getPlatformContent(
        botController: BotController<TUserData, TPlatformState>,
        platformClass: IPlatformAdapter,
    ): string | object | Promise<string | object> {
        this.#applyResponseI18n(botController);
        this.#warnEphemeralUnsupported(botController, platformClass);
        const userDataLength = this.#applyOldIntentName(botController);
        const stateData = this.#getStateData(botController, userDataLength);
        if (botController.isSendRating) {
            const rating = platformClass.getRatingContext(botController);
            return isPromise(rating)
                ? (rating as Promise<string | object>).then((r) =>
                      this.#finishPlatformContent(botController, platformClass, r, stateData),
                  )
                : this.#finishPlatformContent(botController, platformClass, rating, stateData);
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
            ? diagnostics.run(diagnostics.host(botController), () =>
                  platformClass.getContent(botController, stateData),
              )
            : platformClass.getContent(botController, stateData);
        if (isPromise(raw)) {
            return (raw as Promise<string | object>).then((r) =>
                this.#finishPlatformContent(
                    botController,
                    platformClass,
                    this.#validateAdapterResult(r, botController),
                    stateData,
                ),
            );
        }
        return this.#finishPlatformContent(
            botController,
            platformClass,
            this.#validateAdapterResult(raw, botController),
            stateData,
        );
    }

    /**
     * Сохраняет состояние в локальное хранилище платформы после готового ответа.
     * @param botController Контроллер текущего запроса
     * @param platformClass Адаптер платформы
     * @param content Готовый ответ платформы
     * @param stateData Состояние для сохранения
     * @returns Ответ платформы (промис — если хранилище асинхронное)
     */
    #finishPlatformContent(
        botController: BotController<TUserData, TPlatformState>,
        platformClass: IPlatformAdapter,
        content: string | object,
        stateData: Record<string, unknown> | undefined,
    ): string | object | Promise<string | object> {
        // Пустое состояние сохранять нечего: у платформ с внешним хранилищем
        // (SmartApp) такой вызов уходил лишним HTTP-запросом на каждый ответ.
        if (botController.platformOptions.usedLocalStorage && stateData) {
            const diagnostics = this.#appContext.diagnostics;
            const res = diagnostics
                ? diagnostics.run(diagnostics.host(botController), () =>
                      platformClass.setLocalStorage(stateData, botController),
                  )
                : platformClass.setLocalStorage(stateData, botController);
            if (res) {
                return res.then(() => content);
            }
        }
        return content;
    }

    /* eslint-enable require-atomic-updates*/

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
     *   if (!ctx.requestObject?.session?.user_id) {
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
        if (typeof arg1 === 'function') {
            if ((arg1 as IPluginFn).isPlugin) {
                const fn = (arg1 as IPluginFn)(this.#appContext, this);
                if (fn) {
                    this.#plugins.push(fn);
                }
            } else {
                this.#globalMiddlewares.push(arg1 as MiddlewareFn);
            }
            return this;
        }
        if (typeof arg1 !== 'string') {
            arg1.init(this.#appContext, this);
            this.#plugins.push(arg1);
        } else if (arg2) {
            this.#platformMiddlewares[arg1] ??= [];
            this.#platformMiddlewares[arg1].push(arg2);
        }
        return this;
    }

    /**
     * Выполняет middleware для текущего запроса
     * @param controller — Контроллер с данными запроса
     * @param appType — Тип платформы
     */
    async #runMiddlewares(controller: BotController, appType: TAppType): Promise<boolean> {
        if (appType) {
            const start = this.#appContext.usedMetric ? performance.now() : 0;

            let index = 0;
            let isEnd = false;
            try {
                let middlewares = this.#globalMiddlewares;
                const next = async (): Promise<void> => {
                    const mw = middlewares[index];
                    if (mw) {
                        index++;
                        await mw(controller, next);
                    } else {
                        isEnd = true;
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
                this.#appContext.logError(
                    `Bot:runMiddlewares: Произошла ошибка при обработке middleware. Текст ошибки: ${(err as Error).message}`,
                    {
                        error: err,
                    },
                );
            }
            if (this.#appContext.usedMetric) {
                this.#appContext.logMetric(EMetric.MIDDLEWARE, performance.now() - start, {
                    platform: appType,
                });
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
     * Получение контроллера приложения
     * Не использовать!
     * @internal
     */
    public getBotController(): BotController<TUserData, TPlatformState> | null {
        return this.#$botController;
    }

    /**
     * Выполняет непосредственную обработку входящего запроса от платформы.
     * Этот метод **не запускает HTTP-сервер** и **не обрабатывает HTTP-запросы напрямую** —
     * он принимает уже распарсенные данные и возвращает результат обработки.
     *
     * Обычно вызывается **внутри {@link webhookHandle}**, но может использоваться напрямую,
     * если вы реализуете собственный обработчик запросов, тестируете логику приложения
     * или запускаете его вне HTTP-контекста (например, из консоли или очереди сообщений).
     *
     * @param {TAppType | null} [appType] - Тип приложения. Если не указан, будет определен автоматически в зависимости от запроса.
     * @param {string | object | null} [content] - Входные данные для обработки (например, текст сообщения или объект запроса).
     * @param {TBotAuth} [auth] - Авторизационный токен
     * @param {string} [clientIp] - IP-адрес клиента. Заполняется автоматически при обработке
     * запроса через {@link webhookHandle}; в {@link webhookEvent} передаётся явно параметром. Доступен middleware
     * (например, `ipFilter`) через `controller.platformOptions.clientIp`.
     * @returns {Promise<TRunResult>} Результат обработки запроса
     * @throws {Error} Если не удаётся определить платформу или отсутствуют данные для обработки.
     *
     * @example
     * ```ts
     * // Обработка запроса
     * const result = await bot.run();
     * console.log(result);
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
        if (this.#closing) {
            return Promise.reject(
                new Error(
                    'Bot закрывается: новые запросы не принимаются. close() дожидается только уже принятых операций.',
                ),
            );
        }
        // Не async: собственный async-кадр run() стоил аллокаций на каждом запросе.
        // Контракт прежний — ошибка всегда приходит отклонённым промисом.
        try {
            return this.#runRequest(appType, content, auth, clientIp);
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
     * @returns Промис ответа платформы
     */
    #runRequest(
        appType: TAppType | null,
        content: string | object | null,
        auth: TBotAuth,
        clientIp: string | undefined,
        onAckEarly?: (ack: IAckEarly) => void,
        ingressHost?: TraceHost,
    ): Promise<TRunResult> {
        const diagnostics = this.#appContext.diagnostics;
        if (!diagnostics) {
            return this.#runTurn(appType, content, auth, clientIp, onAckEarly);
        }
        const host = ingressHost ?? diagnostics.create(appType, 'parse');
        if (ingressHost) {
            diagnostics.stage(host, 'parse');
        }
        return diagnostics.inbound(host, () =>
            this.#runTurn(appType, content, auth, clientIp, onAckEarly, host),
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
     * @returns Промис ответа платформы
     */
    #runTurn(
        appType: TAppType | null,
        content: string | object | null,
        auth: TBotAuth,
        clientIp: string | undefined,
        onAckEarly?: (ack: IAckEarly) => void,
        host?: TraceHost,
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
        const correctContent = this.#parseContent(content || this._content);
        if (!correctContent) {
            const msg = `${appType ? `Для платформы "${appType}"` : 'Пришел не корректный запрос в котором'} передано пустое содержимое, дальнейшая обработка невозможна.`;
            this.#appContext.logError(msg);
            throw new BotBadRequestError(msg);
        }
        const botController: BotController<TUserData, TPlatformState> =
            this.#$botController || new this.#botControllerClass(this.#appContext);
        if (this.#$botController) {
            botController.setAppContext(this.#appContext);
        }
        botController.appType = appType || this.#getAppType(correctContent);
        const platformClass = botController.appType
            ? this.#appContext.platforms[botController.appType]
            : null;
        if (platformClass) {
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
                ? diagnostics.run(host, () =>
                      platformClass.setQueryData(correctContent, botController),
                  )
                : platformClass.setQueryData(correctContent, botController);
            if (isPromise(res)) {
                return this.#track(
                    res.then((parsed) =>
                        this.#afterQueryData(parsed, botController, platformClass, onAckEarly),
                    ),
                );
            }
            return this.#afterQueryData(res, botController, platformClass, onAckEarly);
        }
        const msg =
            'Не удалось определить платформу, от которой пришел запрос. Дальнейшая обработка невозможна.';
        this.#appContext.logError(msg);
        throw new BotBadRequestError(msg);
    }

    /**
     * Продолжение {@link run} после разбора запроса адаптером.
     * @param parsed Результат `setQueryData`: `false` — адаптер не смог разобрать запрос
     * @param botController Контроллер запроса
     * @param platformClass Адаптер платформы
     * @param onAckEarly Хук раннего подтверждения
     * @returns Промис ответа платформы
     */
    #afterQueryData(
        parsed: boolean,
        botController: BotController<TUserData, TPlatformState>,
        platformClass: IPlatformAdapter,
        onAckEarly?: (ack: IAckEarly) => void,
    ): Promise<TRunResult> {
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
        this.#coordinationUsed = true;
        if (sessionKey === null || sessionKey === '') {
            if (diagnostics === null) {
                return this.#runAppCore(botController, platformClass, appType, null, sessionKey);
            }
            return this.#runAppDiag(
                diagnostics,
                botController,
                platformClass,
                appType,
                null,
                sessionKey,
            );
        }
        return this.#enqueueTurn(botController, platformClass, appType, sessionKey);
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
        this.#activeOperations++;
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
            this.#finishOperation();
        }
    }

    /**
     * Создаёт встроенную очередь с готовым раннером: замыкание одно на бота,
     * а не на запрос.
     * @returns In-memory очередь разговоров
     */
    #createDefaultQueue(): UserQueues {
        return new UserQueues((controller, platformClass, appType, entry, sessionKey) => {
            const botController = controller as BotController<TUserData, TPlatformState>;
            const diagnostics = this.#appContext.diagnostics;
            if (diagnostics === null) {
                return this.#runAppCore(botController, platformClass, appType, entry, sessionKey);
            }
            return this.#runAppDiag(
                diagnostics,
                botController,
                platformClass,
                appType,
                entry,
                sessionKey,
            );
        });
    }

    /**
     * Ставит запрос в очередь разговора. Режим и пределы считаются здесь:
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
        // Свободный разговор встроенной очереди идёт напрямую, без контекста
        // и замыканий. Занятый вернёт null — ниже общий путь с ожиданием,
        // поэтому семантика режимов не меняется.
        if (this.#turnQueue instanceof UserQueues) {
            const direct = this.#turnQueue.runDirect(
                botController,
                platformClass,
                appType,
                sessionKey,
            );
            if (direct !== null) {
                return direct;
            }
        }
        const concurrency = this.#appContext.appConfig.turnConcurrency;
        // Срок ответа читается один раз: голосовые адаптеры возвращают константу,
        // но повторный вызов в #getTurnWait — лишняя работа на каждом запросе.
        const responseTimeout = platformClass.getResponseTimeout?.() ?? null;
        const mode: TTurnConcurrencyMode =
            responseTimeout !== null ? 'wait' : (concurrency?.mode ?? 'wait');
        const context = new TurnQueueContext(
            appType,
            sessionKey,
            mode,
            this.#getTurnWait(
                platformClass,
                botController,
                responseTimeout,
                concurrency?.maxWait ?? USER_QUEUE_MAX_WAIT,
            ),
            concurrency?.maxQueue ?? USER_QUEUE_MAX_DEPTH,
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

    #parseContent(content: TBotContent): TBotContent {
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
     * Отправляет HTTP-ответ платформе с защитой от исключений пользовательского
     * `responseCb`: колбэк может бросить синхронно или вернуть отклонённый промис
     * (async-функция). Без защиты исключение выходит из `webhookHandle` как
     * unhandled rejection и валит процесс бота. При сбое колбэка ответ отправляется
     * по умолчанию.
     */
    #sendWebhookResponse(
        req: IncomingMessage,
        res: ServerResponse,
        state: IBotResponseState,
        responseCb?: TBotResponseCb,
        trackResponse = true,
    ): void {
        if (res.writableEnded || (responseCb && this.#webhookResponses.has(res))) {
            return;
        }
        // Владение фиксируется до callback: async-отправка ещё не завершила сокет.
        if (responseCb) {
            this.#webhookResponses.add(res);
        }
        let result: unknown;
        try {
            result = send(req, res, state, responseCb);
        } catch (error) {
            this.#appContext.logError(
                'Bot:webhookHandle(): Пользовательский responseCb выбросил исключение при отправке ответа. Ответ отправлен по умолчанию.',
                { error },
            );
            this.#fallbackSend(res, state);
            return;
        }
        if (
            result &&
            typeof result === 'object' &&
            typeof (result as PromiseLike<unknown>).then === 'function'
        ) {
            const response = (result as Promise<void>).catch((error: unknown) => {
                this.#appContext.logError(
                    'Bot:webhookHandle(): Пользовательский responseCb завершился ошибкой.',
                    { error },
                );
                // Асинхронный колбэк, упавший ДО отправки, оставлял платформу без
                // ответа: Telegram реплеит апдейт бесконечно. Отправляем ответ сами,
                // если колбэк его так и не отправил (sync-бросок делает #fallbackSend).
                if (!res.writableEnded) {
                    this.#fallbackSend(res, state);
                }
            });
            if (trackResponse) {
                void this.#track(response);
            }
        }
    }

    /**
     * Резервная отправка ответа, когда колбэк пользователя упал до отправки.
     * Заголовки уже могут быть отправлены частично сработавшим колбэком —
     * тогда Node бросит ERR_HTTP_HEADERS_SENT, что здесь же и гасится.
     */
    #fallbackSend(res: ServerResponse, state: IBotResponseState): void {
        try {
            defaultSend(res, state);
        } catch (error) {
            this.#appContext.logWarn(
                'Bot:webhookHandle(): Не удалось отправить ответ по умолчанию (заголовки уже отправлены).',
                { error },
            );
        }
    }

    #isWebhookError(
        req: IncomingMessage,
        res: ServerResponse,
        responseCb?: TBotResponseCb,
    ): boolean {
        const method = req.method ?? '';
        // GET разрешён только протоколам с ingress-хуком для проверки адреса;
        // прочие методы ядро не принимает вовсе.
        if (
            method !== 'POST' &&
            !(
                method === 'GET' &&
                Object.values(this.#appContext.platforms).some((adapter) => adapter.handleIngress)
            )
        ) {
            // 404, а не «плохое тело»: у не-POST запроса payload нет по определению —
            // так пробы мониторинга получают честный «метод не поддерживается».
            this.#webhookHandleError(req, res, 404, responseCb);
            return true;
        }
        const contentLength = req.headers['content-length'];
        if (contentLength && parseInt(contentLength) > MAX_REQUEST_SIZE) {
            this.#webhookHandleError(req, res, 413, responseCb);
            return true;
        }
        return false;
    }

    #webhookHandleError(
        req: IncomingMessage,
        res: ServerResponse,
        code: number,
        responseCb?: TBotResponseCb,
        customBody?: string,
        trackResponse = true,
    ): void {
        let body = 'Bad Request';
        let statusCode = code;
        switch (code) {
            case 400:
                body = customBody ?? 'Empty request';
                break;
            case 422:
                statusCode = 400;
                body = 'Invalid JSON';
                break;
            case 413:
                body = 'Request entity too large';
                break;
            case 401:
                body = 'Invalid token';
                break;
            case 404:
                body = 'Not found';
                break;
            case 503:
                body = 'Service Unavailable';
                break;
            case 500:
                body = 'Internal Server Error';
                break;
        }
        return this.#sendWebhookResponse(
            req,
            res,
            {
                statusCode,
                body,
                defaultSend,
            },
            responseCb,
            trackResponse,
        );
    }

    /**
     * Обрабатывает входящий webhook-запрос от поддерживаемой платформы (Telegram, VK, Алиса и др.).
     * Метод автоматически распознаёт платформу по заголовкам или телу запроса и делегирует обработку
     * соответствующему адаптеру. Ответ отправляется автоматически через переданный объект `res`.
     *
     * @param req - Объект входящего запроса (IncomingMessage или совместимый)
     * @param res - Объект ответа (ServerResponse или совместимый)
     * @param responseCb - Callback, для пользовательской обработки ответа пользователю. Стоит использовать в том случае, если есть необходимость переопределить стандартный ответ фреймворка.
     * Если передан, ВЫ ДОЛЖНЫ вызвать res.end() самостоятельно.
     * Без колбэка фреймворк автоматически завершит ответ через res.end().
     *
     * @example
     * ```ts
     * // Использование с Express
     * // Важно: НЕ подключайте express.json() перед обработчиком —
     * // webhookHandle сам читает тело запроса, а парсер съест стрим.
     * import express from 'express';
     * const app = express();
     *
     * const bot = new Bot();
     *
     * app.post('/webhook', (req, res) => bot.webhookHandle(req, res));
     * ```
     * @example
     * // Использование с встроенным HTTP-сервером Node.js
     * import { createServer } from 'http';
     *
     * const bot = new Bot();
     * const server = createServer((req, res) => {
     *   if (req.method === 'POST' && req.url === '/webhook') {
     *     bot.webhookHandle(req, res);
     *   } else {
     *     res.statusCode = 404;
     *     res.end();
     *   }
     * });
     * server.listen(3000);
     * @example
     * ```ts
     * // Пример с переопределением ответа
     * import { createServer } from 'http';
     *
     * const bot = new Bot();
     * const server = createServer((req, res) => {
     *   if (req.method === 'POST' && req.url === '/webhook') {
     *     // В случае если вернулся статус отличный от 200, вернет содержимое какой-то страницы.
     *     bot.webhookHandle(req, res, (_reg: IncomingMessage, _res: ServerResponse, state: IBotResponseState) => {
     *          if (state.statusCode === 200) {
     *              return state.defaultSend(_res, state);
     *          }
     *          _res.statusCode = 200;
     *          _res.end('Страница с ошибкой'); // Какое-то содержимое страницы
     *     });
     *   } else {
     *     res.statusCode = 404;
     *     res.end();
     *   }
     * });
     * server.listen(3000);
     *
     * ```
     */
    public webhookHandle(
        req: IncomingMessage,
        res: ServerResponse,
        responseCb?: TBotResponseCb,
    ): Promise<void> {
        // Флаг закрытия проверяется синхронно, до любых await: новые внешние
        // операции отклоняются, даже если вызывающий не ждёт промис.
        if (this.#closing) {
            this.#webhookHandleError(req, res, 503, responseCb, 'Service Unavailable', false);
            return Promise.resolve();
        }
        if (this.#isWebhookError(req, res, responseCb)) {
            return Promise.resolve();
        }
        // Вся обработка доставки — одна принятая операция: ingress, чтение тела,
        // очередь и весь последовательный цикл batch. close() дожидается её.
        return this.#webhookHandleImpl(req, res, responseCb);
    }

    /**
     * Реализация {@link webhookHandle}: pipeline ingress → верификация →
     * дедупликация → (batch | run) → ack → ответ. Ровно один владелец
     * HTTP-ответа: после раннего подтверждения последующие ответы не отправляются.
     * TODO(perf): исследовать остаточный overhead JSON-входа; стенд — benchmark/comparison/ingress.js.
     */
    async #webhookHandleImpl(
        req: IncomingMessage,
        res: ServerResponse,
        responseCb?: TBotResponseCb,
    ): Promise<void> {
        const diagnostics = this.#appContext.diagnostics;
        const ingressHost = diagnostics?.create(null, 'ingress');
        const exchange: IWebhookExchange = {
            req,
            res,
            responseCb,
            receiptMs: Date.now(),
            startTimer: 0,
            appType: null,
            adapter: undefined,
            query: null,
            delivery: null,
            serverError: false,
            queryParsed: false,
            acked: false,
            ackContext: null,
        };
        let clientAbort: WebhookClientSignal | null = null;
        const getClientSignal = (): AbortSignal =>
            (clientAbort ??= new WebhookClientSignal(res)).signal;
        this.#activeOperations++;
        try {
            exchange.startTimer = this.#startWebhookTimer();
            const data = await readRequestData(req);
            const auth = getBearerToken(req.headers?.authorization);
            const clientIp = req.socket?.remoteAddress;
            const routed = routeIngress(this.#appContext.platforms, req, data);
            const ingress = isPromise(routed) ? await routed : routed;
            if (!this.#resolveWebhookInput(exchange, data, ingress, ingressHost)) {
                return;
            }
            const split = exchange.adapter?.splitDelivery?.(exchange.query);
            if (split !== null && split !== undefined && exchange.adapter) {
                return await this.#processBatchDelivery(
                    this.#createBatchDelivery(
                        exchange,
                        split,
                        getClientSignal,
                        auth,
                        clientIp,
                        ingressHost,
                    ),
                );
            }
            const acceptance = this.#acceptSingleDelivery(exchange, data.text, getClientSignal);
            if (!(isPromise(acceptance) ? await acceptance : acceptance)) {
                return;
            }
            const result = await this.#runRequest(
                exchange.appType,
                exchange.query,
                auth,
                clientIp,
                (ack) => {
                    exchange.ackContext = this.#scheduleWebhookAck(exchange, ack);
                },
                ingressHost,
            );
            this.#completeWebhookTurn(exchange, result);
        } catch (error) {
            diagnostics?.unhandled(ingressHost, error);
            exchange.serverError = this.#handleWebhookFailure(exchange, error);
        } finally {
            diagnostics?.endOptional(ingressHost);
            (clientAbort as WebhookClientSignal | null)?.dispose();
            exchange.ackContext?.dispose();
            const finished = this.#finishDelivery(exchange.delivery, !exchange.serverError);
            if (isPromise(finished)) {
                await finished;
            }
            this.#finishOperation();
        }
    }

    /** Принимает одиночную доставку до запуска логики, сохраняя синхронный in-memory путь. */
    #acceptSingleDelivery(
        exchange: IWebhookExchange,
        body: string,
        clientSignal: () => AbortSignal,
    ): boolean | Promise<boolean> {
        if (!exchange.appType || !exchange.adapter) {
            return true;
        }
        this.#coordinationUsed = true;
        const accepted = this.#deliveryDedup.accept(
            exchange.adapter,
            exchange.query,
            body,
            clientSignal,
        );
        return isPromise(accepted)
            ? accepted.then((value) => this.#acceptWebhookDelivery(exchange, value))
            : this.#acceptWebhookDelivery(exchange, accepted);
    }

    /** Фиксирует принятую доставку либо завершает повтор готовым подтверждением. */
    #acceptWebhookDelivery(exchange: IWebhookExchange, accepted: TDeliveryAcceptance): boolean {
        if (accepted && 'duplicate' in accepted) {
            this.#sendAckResponse(
                exchange.req,
                exchange.res,
                accepted.respond,
                exchange.responseCb,
            );
            return false;
        }
        exchange.delivery = accepted;
        return true;
    }

    /** Разрешает ingress или JSON-вход и завершает challenge/отказы до запуска логики. */
    #resolveWebhookInput(
        exchange: IWebhookExchange,
        data: IRequestData,
        ingress: Awaited<ReturnType<typeof routeIngress>>,
        ingressHost?: TraceHost,
    ): boolean {
        if (ingress?.result.ack) {
            if (ingress.result.ack.statusCode === 401 || ingress.result.ack.statusCode === 403) {
                const diagnostics = this.#appContext.diagnostics;
                if (diagnostics) {
                    const host = ingressHost ?? diagnostics.create(ingress.appType, 'ingress');
                    host.platform = ingress.appType;
                    diagnostics.error(host, 'ingress', undefined, 'webhook.auth_failed', true);
                }
            }
            if (this.#appContext.usedMetric) {
                this.#recordWebhookEnd(
                    ingress.appType,
                    exchange.startTimer,
                    (ingress.result.ack.statusCode ?? 200) < 400,
                );
            }
            this.#sendAckResponse(
                exchange.req,
                exchange.res,
                ingress.result.ack,
                exchange.responseCb,
            );
            return false;
        }
        // Не-POST запросы (GET/HEAD-пробы мониторинга, health-check сторонних
        // систем) на JSON-пути не несут payload: честный 404 вместо падения
        // в JSON.parse пустого тела и 422 «Невозможно распарсить тело».
        if (!ingress && (exchange.req.method ?? '') !== 'POST') {
            this.#webhookHandleError(exchange.req, exchange.res, 404, exchange.responseCb);
            return false;
        }
        exchange.query = ingress ? ingress.result.query! : JSON.parse(data.text);
        // Ingress-адаптер по контракту возвращает payload; null вместо него —
        // нарушение контракта, такому запросу честный 400, а не путь через #runTurn
        if (!exchange.query) {
            this.#webhookHandleError(exchange.req, exchange.res, 400, exchange.responseCb);
            return false;
        }
        exchange.appType = ingress
            ? ingress.appType
            : this.#getAppType(exchange.query, exchange.req.headers);
        exchange.adapter = ingress
            ? ingress.adapter
            : exchange.appType
              ? this.#appContext.platforms[exchange.appType]
              : undefined;
        // Ingress уже проверил подлинность; повторная проверка нужна только JSON-пути.
        if (
            !ingress &&
            exchange.adapter &&
            !this.#verifyWebhookQuery(
                exchange.appType!,
                exchange.adapter,
                exchange.req,
                data.text,
                exchange.query,
                ingressHost,
            )
        ) {
            this.#webhookHandleError(exchange.req, exchange.res, 401, exchange.responseCb);
            return false;
        }
        exchange.queryParsed = true;
        return true;
    }

    /** Формирует контекст пачки только для адаптеров, разделяющих доставку на события. */
    #createBatchDelivery(
        exchange: IWebhookExchange,
        split: unknown[] | ISplitDeliveryResult,
        clientAbort: () => AbortSignal,
        auth: TBotAuth,
        clientIp: string | undefined,
        diagnosticHost?: TraceHost,
    ): IBatchDelivery {
        return {
            diagnosticHost,
            req: exchange.req,
            res: exchange.res,
            responseCb: exchange.responseCb,
            appType: exchange.appType!,
            adapter: exchange.adapter!,
            auth,
            clientIp,
            startTimer: exchange.startTimer,
            deadlineMs: this.#getAckDeadlineFor(exchange.adapter, exchange.receiptMs),
            receiptMs: exchange.receiptMs,
            split,
            clientAbort,
        };
    }

    /** Завершает принятую операцию и будит close(), когда активных операций больше нет. */
    #finishOperation(): void {
        if (--this.#activeOperations === 0 && this.#onOperationsDrained) {
            this.#onOperationsDrained();
            this.#onOperationsDrained = null;
        }
    }

    #startWebhookTimer(): number {
        if (!this.#appContext.usedMetric) {
            return 0;
        }
        this.#appContext.logMetric(EMetric.START_WEBHOOK, Date.now(), {});
        return performance.now();
    }

    #recordWebhookEnd(appType: string | null, startTimer: number, success: boolean): void {
        this.#appContext.logMetric(EMetric.END_WEBHOOK, performance.now() - startTimer, {
            appType,
            success,
        });
    }

    /** Проверяет legacy JSON-подпись, не записывая тело и секретные заголовки в лог. */
    #verifyWebhookQuery(
        appType: string,
        adapter: IPlatformAdapter,
        req: IncomingMessage,
        body: string,
        query: TBotContent,
        ingressHost?: TraceHost,
    ): boolean {
        if (adapter.isCorrectQuery(body, req.headers, query)) {
            return true;
        }
        const diagnostics = this.#appContext.diagnostics;
        if (diagnostics) {
            const host = ingressHost ?? diagnostics.create(appType, 'ingress');
            host.platform = appType;
            diagnostics.error(host, 'ingress', undefined, 'webhook.auth_failed', true);
        }
        this.#appContext.logError(
            `Bot:webhookHandle(): Для платформы "${appType}", пришел запрос с неверным токеном. Дальнейшая обработка запроса остановлена.`,
            {
                method: req.method,
                url: req.url,
                remoteAddress: req.socket?.remoteAddress,
                userAgent: req.headers?.['user-agent'],
            },
        );
        return false;
    }

    /** Разрешённый адаптером ack: таймер и уведомление ожидающих повторов. */
    #scheduleWebhookAck(exchange: IWebhookExchange, ack: IAckEarly): IAckContext {
        const { req, res, responseCb, appType, adapter, receiptMs, delivery } = exchange;
        const context = createAckContext(this.#getAckDeadlineFor(adapter, receiptMs), receiptMs);
        context.mark(ack);
        context.promise
            .then((allowed) => {
                exchange.acked = true;
                this.#ackDelivery(delivery, allowed);
                if (this.#appContext.usedMetric) {
                    this.#appContext.logMetric(EMetric.WEBHOOK_ACK_EARLY, 1, { appType });
                }
                this.#sendAckResponse(req, res, allowed, responseCb);
            })
            .catch((error: unknown) => {
                this.#appContext.logError('Bot:webhookHandle(): Ошибка отправки раннего ack.', {
                    error,
                });
            });
        return context;
    }

    /**
     * Сохраняет ранний ack у провайдера дедупликации. Ответ уже отправляется,
     * поэтому ошибка асинхронного провайдера только логируется.
     * @param delivery Дескриптор доставки
     * @param ack Разрешённое раннее подтверждение
     */
    #ackDelivery(delivery: IDeliveryHandle | null, ack: IAckEarly): void {
        try {
            const stored = this.#deliveryDedup.setDeliveryAck(delivery, ack);
            if (isPromise(stored)) {
                // Запись ack должна завершиться до destroy провайдера в close().
                void this.#track(
                    stored.catch((error: unknown) => {
                        this.#appContext.logError(
                            'Bot: дедупликация не сохранила ранний ack доставки.',
                            { error },
                        );
                    }),
                );
            }
        } catch (error) {
            this.#appContext.logError('Bot: дедупликация не сохранила ранний ack доставки.', {
                error,
            });
        }
    }

    /**
     * Сообщает провайдеру дедупликации исход доставки. Ошибка не должна
     * подменять ответ платформе или ломать batch.
     * @param delivery Дескриптор доставки
     * @param processed `false` — сбой сервера, повтор обрабатывается заново
     */
    #finishDelivery(delivery: IDeliveryHandle | null, processed: boolean): void | Promise<void> {
        try {
            const finished = this.#deliveryDedup.finish(delivery, processed);
            if (isPromise(finished)) {
                return finished.catch((error: unknown) => {
                    this.#appContext.logError('Bot: дедупликация не сохранила исход доставки.', {
                        error,
                    });
                });
            }
        } catch (error) {
            this.#appContext.logError('Bot: дедупликация не сохранила исход доставки.', { error });
        }
    }

    /** Завершает метрики и отправляет результат, если ранний ack ещё не занял ответ. */
    #completeWebhookTurn(exchange: IWebhookExchange, result: TRunResult): void {
        if (exchange.ackContext && exchange.ackContext.blocked() && this.#appContext.usedMetric) {
            this.#appContext.logMetric(EMetric.WEBHOOK_ACK_BLOCKED, 1, {
                appType: exchange.appType,
            });
        }
        const statusCode = result === 'notFound' ? 404 : 200;
        if (this.#appContext.usedMetric && exchange.startTimer) {
            this.#appContext.logMetric(
                EMetric.END_WEBHOOK,
                performance.now() - exchange.startTimer,
                {
                    appType: exchange.appType,
                    success: statusCode === 200,
                },
            );
        }
        if (!exchange.acked && !exchange.res.writableEnded) {
            return this.#sendWebhookResponse(
                exchange.req,
                exchange.res,
                {
                    statusCode,
                    body: result,
                    defaultSend,
                },
                exchange.responseCb,
            );
        }
        // Ack уже ушёл: turn завершился, его результат доставляется
        // native-способом (чат-платформы отвечают через API).
    }

    /** Классифицирует отказ до/после разбора; возвращает признак повторяемой серверной ошибки. */
    #handleWebhookFailure(exchange: IWebhookExchange, error: unknown): boolean {
        const canRespond = !exchange.acked && !exchange.res.writableEnded;
        if (error instanceof SyntaxError && !exchange.queryParsed) {
            this.#appContext.logError(
                `Bot:webhookHandle(): Невозможно распарсить тело запроса как JSON. Убедитесь, что платформа "${exchange.appType}" отправляет корректные данные: ${error.message}`,
                { file: 'Bot:webhookHandle()', error },
            );
            if (canRespond) {
                this.#webhookHandleError(exchange.req, exchange.res, 422, exchange.responseCb);
            }
            return false;
        }
        if (error instanceof BotBadRequestError) {
            if (canRespond) {
                this.#webhookHandleError(
                    exchange.req,
                    exchange.res,
                    400,
                    exchange.responseCb,
                    'Bad Request',
                );
            }
            return false;
        }
        this.#appContext.logError(
            `Bot:webhookHandle(): Произошла ошибка при работе приложения для платформы "${exchange.appType}": ${error instanceof Error ? error.message : String(error)}`,
            { error },
        );
        if (canRespond) {
            this.#webhookHandleError(exchange.req, exchange.res, 500, exchange.responseCb);
        }
        return true;
    }

    /**
     * Отправляет ответ раннего подтверждения (или повтора) с заголовками.
     * @param req HTTP-запрос
     * @param res HTTP-ответ
     * @param ack Дескриптор подтверждения: статус, тело, заголовки
     * @param responseCb Пользовательская обработка ответа
     */
    #sendAckResponse(
        req: IncomingMessage,
        res: ServerResponse,
        ack: { statusCode?: number; body?: TBotContent; headers?: Record<string, string> } | null,
        responseCb?: TBotResponseCb,
    ): void {
        if (ack === null) {
            return;
        }
        this.#sendWebhookResponse(
            req,
            res,
            {
                statusCode: ack.statusCode ?? 200,
                body: ack.body ?? 'ok',
                ...(ack.headers ? { headers: ack.headers } : {}),
                defaultSend,
            },
            responseCb,
        );
    }

    /**
     * Эффективный ack-дедлайн платформы для конкретного запроса: минимум из
     * конфигурации `webhookAckTimeout` и протокольного срока адаптера
     * (`getAckDeadline`). Ни один не задан — `null`, deadline-подтверждение
     * невозможно. Дедлайн — отдельное понятие и на `getResponseTimeout`
     * (очередь голосовых платформ) не влияет.
     * @param adapter Адаптер распознанной платформы
     * @param receiptMs Момент начала приёма запроса
     * @returns Абсолютный дедлайн (`Date.now()`-шкала) или `null`
     */
    #getAckDeadlineFor(adapter: IPlatformAdapter | undefined, receiptMs: number): number | null {
        const config = this.#appContext.appConfig.webhookAckTimeout;
        let deadline = typeof config === 'number' && config > 0 ? receiptMs + config : null;
        const protocol = adapter?.getAckDeadline?.() ?? null;
        if (protocol !== null && protocol > 0) {
            deadline =
                deadline === null ? receiptMs + protocol : Math.min(deadline, receiptMs + protocol);
        }
        return deadline;
    }

    /**
     * Гонит работу против раннего подтверждения. Ошибка работы превращается
     * в результат гонки — unhandled rejection из параллельной ветки гонки
     * недопустим. После отправки ack работа дожидается до конца: от исхода
     * зависит дедупликация.
     * @param work Промис работы (turn или цикл batch)
     * @param ackContext Контекст раннего подтверждения
     * @returns Разрешённый ack или `null`, если работа завершилась раньше
     */
    #awaitWorkWithAck(work: Promise<unknown>, ackContext: IAckContext): Promise<IAckEarly | null> {
        // Резолв по первому исходу: подтверждение отправляется вызвающим сразу,
        // работа дожидается отдельно — ack не может ждать завершения handler'а.
        return new Promise((resolve) => {
            const completed = (): void => resolve(null);
            ackContext.promise.then(resolve, completed);
            work.then(completed, completed);
        });
    }

    /**
     * Batch-конверт: одно HTTP-тело несёт несколько логических событий.
     * Подпись проверена по исходному конверту ДО разделения; события
     * обрабатываются строго последовательно (setQueryData до очереди и
     * асинхронно — параллельный запуск не гарантирует порядок). Сбой одного
     * события не останавливает остальные; HTTP-ответ отправляется один раз.
     */
    async #processBatchDelivery(params: IBatchDelivery): Promise<void> {
        const { req, res, responseCb, appType, deadlineMs } = params;
        const split = params.split;
        const events = Array.isArray(split) ? split : split.events;
        const envelopeAck = Array.isArray(split) ? undefined : split.ack;
        let ackContext: IAckContext | null = null;
        let acked = false;
        if (events.length === 0) {
            // Конверт без событий — пустое подтверждение.
            return this.#sendAckResponse(req, res, envelopeAck ?? {}, responseCb);
        }
        try {
            ackContext = createAckContext(deadlineMs, params.receiptMs);
            // Ack конверта адаптер определяет явно после верификации и разбора
            // структуры — не по первому событию. Per-request ackEarly событий
            // для HTTP-ответа не используется (hook не передаётся).
            if (envelopeAck) {
                ackContext.mark(envelopeAck);
            }
            const loop = this.#runBatchEvents(params, events);
            const earlyAck = await this.#awaitWorkWithAck(loop, ackContext);
            if (earlyAck) {
                acked = true;
                if (this.#appContext.usedMetric) {
                    this.#appContext.logMetric(EMetric.WEBHOOK_ACK_EARLY, 1, { appType });
                }
                this.#sendAckResponse(req, res, earlyAck, responseCb);
            } else if (ackContext.blocked()) {
                if (this.#appContext.usedMetric) {
                    this.#appContext.logMetric(EMetric.WEBHOOK_ACK_BLOCKED, 1, { appType });
                }
            }
            // Цикл дожидается после ack: сбои событий уже обработаны внутри.
            const retryable = await loop;
            this.#completeBatchDelivery(params, acked, envelopeAck, retryable);
        } finally {
            ackContext?.dispose();
        }
    }

    /** Завершает метрики пачки и выбирает единственный итоговый ответ конверта. */
    #completeBatchDelivery(
        params: IBatchDelivery,
        acked: boolean,
        envelopeAck: IAckEarly | undefined,
        retryable: number,
    ): void {
        const { req, res, responseCb, appType, adapter, startTimer } = params;
        if (this.#appContext.usedMetric && startTimer) {
            this.#appContext.logMetric(EMetric.END_WEBHOOK, performance.now() - startTimer, {
                appType,
                success: retryable === 0,
            });
        }
        if (acked || res.writableEnded) {
            // Ack уже отправлен: ошибки обработаны в приложении (лог и
            // метрика), повтор платформы на весь конверт не предусмотрен.
            return;
        }
        if (retryable > 0) {
            // Сигнал повторной доставки: успешные события при повторе
            // пропускаются по per-event дедупликации. Переопределяется
            // адаптером, если протокол требует успешного HTTP-ответа
            // даже при отказе прикладной обработки.
            const refused = adapter.getRetryResponse?.() ?? null;
            return this.#sendAckResponse(
                req,
                res,
                {
                    statusCode: refused?.statusCode ?? 500,
                    body: refused?.body ?? 'Internal Server Error',
                },
                responseCb,
            );
        }
        // Все события processed/rejected/skipped — подтверждение конверта.
        return this.#sendAckResponse(req, res, envelopeAck ?? {}, responseCb);
    }

    /** Выполняет события последовательно и считает только временные отказы. */
    async #runBatchEvents(params: IBatchDelivery, events: unknown[]): Promise<number> {
        const { appType, adapter, auth, clientIp, clientAbort } = params;
        let retryable = 0;
        for (const event of events) {
            if (event === null || typeof event !== 'object') {
                // Событие-не-объект в пачке — некорректное: пропускаем
                // без дедупликации (доставки у него нет).
                this.#appContext.logWarn(
                    `Bot:batch(): событие конверта платформы "${appType}" не является JSON-объектом и пропущено.`,
                    { platform: appType },
                );
                continue;
            }
            this.#coordinationUsed = true;
            const accepted = await this.#deliveryDedup.acceptEvent(adapter, event, clientAbort);
            if (accepted && 'duplicate' in accepted) {
                if (accepted.respond === null || accepted.respond.statusCode >= 400) {
                    retryable++;
                }
                // Событие уже обработано или его исходная операция
                // подтверждена ранним ack — пропускаем без повторной логики.
                continue;
            }
            try {
                const diagnostics = this.#appContext.diagnostics;
                const host = diagnostics?.create(appType, 'parse', params.diagnosticHost ?? null);
                await this.#runRequest(appType, event, auth, clientIp, undefined, host);
                const finished = this.#finishDelivery(accepted, true);
                if (isPromise(finished)) {
                    await finished;
                }
            } catch (error) {
                if (error instanceof BotBadRequestError) {
                    // Некорректное событие: повтор бесполезен, доставка
                    // считается обработанной.
                    const rejected = this.#finishDelivery(accepted, true);
                    if (isPromise(rejected)) {
                        await rejected;
                    }
                    this.#appContext.logWarn(
                        `Bot:batch(): событие конверта платформы "${appType}" отклонено как некорректное: ${error.message}`,
                        { platform: appType, error },
                    );
                    continue;
                }
                // Временная ошибка: запись дедупликации забывается —
                // повтор доставит событие заново. Соседние события не
                // останавливаются.
                const failed = this.#finishDelivery(accepted, false);
                if (isPromise(failed)) {
                    await failed;
                }
                retryable++;
                if (this.#appContext.usedMetric) {
                    this.#appContext.logMetric(EMetric.TURN_BATCH_FAILED, 1, {
                        appType,
                    });
                }
                this.#appContext.logError(
                    `Bot:batch(): событие конверта платформы "${appType}" завершилось ошибкой: ${error instanceof Error ? error.message : String(error)}`,
                    { platform: appType, error },
                );
            }
        }

        return retryable;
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
     * @param {IWebhookEventOptions} [options] - HTTP-метод и URL исходного запроса. Передача объекта
     *        включает ingress-путь (`handleIngress`): form-urlencoded, GET-challenge, подпись по байтам.
     *        Без опций тело разбирается как JSON.
     * @returns {Promise<IWebhookEventResult>} Объект с HTTP-статусом, телом и заголовками ответа
     *          (заголовки задаёт ingress-хук, например для challenge).
     *
     * @remarks
     * Ранний ack, batch и `splitDelivery` в `webhookEvent` не выполняются: после возврата ответа
     * serverless-процесс может быть заморожен. Эти возможности доступны через {@link webhookHandle}.
     *
     * @example
     * ```ts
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
        // Флаг закрытия — синхронно: новые внешние операции отклоняются сразу.
        if (this.#closing) {
            return Promise.resolve({ statusCode: 503, body: 'Service Unavailable' });
        }
        // close() ждёт #activeOperations: отдельный реестр промисов и два
        // обработчика на каждый запрос не нужны.
        this.#activeOperations++;
        let result: Promise<IWebhookEventResult>;
        try {
            // JSON-путь обходится без промежуточных обёрток тела и запроса.
            result =
                options === undefined
                    ? this.#webhookEventJson(data, headers, clientIp)
                    : this.#webhookEventImpl(data, headers, clientIp, options);
        } catch (error) {
            // Синхронное исключение JSON-пути обязано стать ответом 500,
            // а не броском из cloud-функции.
            result = Promise.reject(error);
        }
        // Cloud-функция обязана вернуть HTTP-ответ: неожиданное исключение
        // (например, circular-объект в data) не должно стать unhandled rejection.
        const promise = result.catch((error: unknown) => {
            this.#appContext.logError(
                'Bot:webhookEvent(): необработанная ошибка подготовки ответа.',
                { error },
            );
            return { statusCode: 500, body: 'Internal Server Error' };
        });
        void promise.then(this.#finishOperationBound, this.#finishOperationBound);
        return promise;
    }

    /**
     * JSON-путь serverless-события без ingress: разбирает тело и сразу отдаёт
     * turn общему обработчику. Обёртки `{body, text, buffer}` и `{query}`
     * нужны только ingress-пути, где байты проверяет подпись.
     *
     * @param data Тело события: строка, `Buffer` или готовый объект
     * @param headers Заголовки запроса
     * @param clientIp IP клиента
     * @returns HTTP-результат для cloud-функции
     */
    #webhookEventJson(
        data: string | Buffer | object | null,
        headers: Record<string, unknown>,
        clientIp: string | undefined,
    ): Promise<IWebhookEventResult> {
        if (data === null) {
            return Promise.resolve({ statusCode: 400, body: 'Empty request' });
        }
        const normalizedHeaders = normalizeWebhookHeaders(headers);
        let query: string | object | null;
        let body: string | object;
        if (typeof data === 'string' || Buffer.isBuffer(data)) {
            body = typeof data === 'string' ? data : data.toString('utf8');
            try {
                query = JSON.parse(body) as string | object | null;
            } catch (error) {
                this.#appContext.logError(
                    `Bot:webhookEvent(): Невозможно распарсить тело запроса как JSON: ${
                        error instanceof Error ? error.message : String(error)
                    }`,
                    { file: 'Bot:webhookEvent()' },
                );
                // 400, как и webhookHandle: некорректный запрос — не ошибка сервера.
                return Promise.resolve({ statusCode: 400, body: 'Invalid JSON' });
            }
            if (!query) {
                return Promise.resolve({ statusCode: 400, body: 'Empty request' });
            }
        } else {
            // JSON.stringify сохраняет контракт: circular-объект даёт 500,
            // как и в общем ingress-пути.
            JSON.stringify(data);
            query = data;
            body = data;
        }
        const auth = getBearerToken(normalizedHeaders.authorization);
        const appType = this.#getAppType(query, normalizedHeaders);
        const adapter = appType ? this.#appContext.platforms[appType] : undefined;
        return this.#runWebhookEventTurn({
            appType,
            adapter,
            query,
            body,
            auth,
            clientIp,
            verified: false,
            headers: normalizedHeaders,
        });
    }

    /**
     * Реализация {@link webhookEvent}: ingress-путь при переданных `options`,
     * иначе разбор тела как JSON. Тело приводится к строке и точным байтам:
     * подпись ingress-хука считается от байтов, JSON — от строки.
     */
    async #webhookEventImpl(
        data: string | Buffer | object | null,
        headers: Record<string, unknown> = {},
        clientIp?: string,
        options?: IWebhookEventOptions,
    ): Promise<IWebhookEventResult> {
        // Байты нужны только ingress-пути: JSON-вход не платит за копию тела.
        const input = this.#readWebhookEventBody(
            options !== undefined && data === null ? '' : data,
            options !== undefined,
        );
        if (input === null) {
            return { statusCode: 400, body: 'Empty request' };
        }
        const normalizedHeaders = normalizeWebhookHeaders(headers);
        let ingress: Awaited<ReturnType<typeof routeIngress>> = null;
        if (options) {
            try {
                const routed = this.#routeEventIngress(input, normalizedHeaders, options);
                const result = isPromise(routed) ? await routed : routed;
                if ('response' in result) {
                    return result.response;
                }
                ingress = result.ingress;
            } catch (error) {
                // Исключение/отказ handleIngress не должны оставлять cloud-функцию
                // без ответа: платформа получит 500 и повторит доставку.
                this.#appContext.logError('Bot:webhookEvent(): ingress-хук завершился ошибкой.', {
                    error,
                });
                return { statusCode: 500, body: 'Internal Server Error' };
            }
        }
        const resolved = this.#resolveWebhookEventQuery(input, ingress);
        if ('response' in resolved) {
            return resolved.response;
        }
        const query = resolved.query;
        const auth = getBearerToken(normalizedHeaders.authorization);
        const appType = ingress?.appType ?? this.#getAppType(query, normalizedHeaders);
        const adapter =
            ingress?.adapter ?? (appType ? this.#appContext.platforms[appType] : undefined);
        return this.#runWebhookEventTurn({
            appType,
            adapter,
            query,
            body: input.body,
            auth,
            clientIp,
            verified: ingress !== null,
            headers: normalizedHeaders,
        });
    }

    /**
     * Прогоняет ingress-хуки для serverless-запроса.
     * @param input Тело события
     * @param headers Нормализованные заголовки
     * @param options HTTP-метод и URL
     * @returns Либо готовый ответ (ack/404), либо найденный ingress
     */
    #routeEventIngress(
        input: { text: string; buffer: Buffer | null },
        headers: Record<string, unknown>,
        options: IWebhookEventOptions,
    ): TWebhookEventIngressResult | Promise<TWebhookEventIngressResult> {
        const routed = routeIngress(
            this.#appContext.platforms,
            {
                method: options.method ?? 'POST',
                url: options.url ?? '/',
                headers: this.#toIngressHeaders(headers),
            },
            { buffer: input.buffer ?? Buffer.from(input.text, 'utf8'), text: input.text },
        );
        return isPromise(routed)
            ? routed.then((ingress) => this.#eventIngressResult(ingress, options))
            : this.#eventIngressResult(routed, options);
    }

    /**
     * Превращает результат ingress в готовый ack/404 или найденный ingress.
     * @param ingress Найденный ingress или `null`
     * @param options HTTP-метод и URL
     * @returns Готовый ответ или ingress для продолжения pipeline
     */
    #eventIngressResult(
        ingress: Awaited<ReturnType<typeof routeIngress>>,
        options: IWebhookEventOptions,
    ): TWebhookEventIngressResult {
        if (ingress?.result.ack) {
            const ack = ingress.result.ack;
            return {
                response: {
                    statusCode: ack.statusCode ?? 200,
                    body: ack.body ?? 'ok',
                    ...(ack.headers ? { headers: ack.headers } : {}),
                },
            };
        }
        // Не-POST без ingress — как webhookHandle: payload у такого запроса нет.
        if (!ingress && (options.method ?? 'POST') !== 'POST') {
            return { response: { statusCode: 404, body: 'Not Found' } };
        }
        return { ingress };
    }

    /**
     * Достаёт разобранный запрос из ingress или JSON-тела.
     * @param input Тело события
     * @param ingress Найденный ingress или `null`
     * @returns Запрос либо готовый ответ об ошибке разбора
     */
    #resolveWebhookEventQuery(
        input: { body: string | object },
        ingress: Awaited<ReturnType<typeof routeIngress>>,
    ): { query: string | object } | { response: IWebhookEventResult } {
        if (ingress) {
            const ingressQuery = ingress.result.query;
            return ingressQuery
                ? { query: ingressQuery }
                : { response: { statusCode: 400, body: 'Bad Request' } };
        }
        if (typeof input.body === 'string') {
            try {
                const query = JSON.parse(input.body) as string | object | null;
                return query ? { query } : { response: { statusCode: 400, body: 'Empty request' } };
            } catch (error) {
                this.#appContext.logError(
                    `Bot:webhookEvent(): Невозможно распарсить тело запроса как JSON: ${
                        error instanceof Error ? error.message : String(error)
                    }`,
                    { file: 'Bot:webhookEvent()' },
                );
                // 400, как и webhookHandle: некорректный запрос — не ошибка сервера.
                return { response: { statusCode: 400, body: 'Invalid JSON' } };
            }
        }
        return { query: input.body };
    }

    /**
     * Выполняет turn serverless-запроса: проверка подписи JSON-пути,
     * дедупликация доставки и обработка с ответом платформе.
     * @param params Параметры запроса и найденный адаптер
     * @returns HTTP-результат для cloud-функции
     */
    async #runWebhookEventTurn(params: {
        appType: string | null;
        adapter: IPlatformAdapter | undefined;
        query: string | object;
        body: string | object;
        auth: TBotAuth;
        clientIp?: string | undefined;
        verified: boolean;
        headers: Record<string, unknown>;
    }): Promise<IWebhookEventResult> {
        const { appType, adapter, query, body, auth, clientIp, verified, headers } = params;
        let delivery: IDeliveryHandle | null = null;
        if (adapter) {
            // Ingress уже проверил подпись; повторная проверка нужна только JSON-пути.
            if (!verified && !adapter.isCorrectQuery(body, headers, query)) {
                // Логируем только мета-информацию, не всё тело запроса.
                this.#appContext.logError(
                    `Bot:webhookEvent(): Для платформы "${appType}" пришёл запрос с неверным токеном. Дальнейшая обработка остановлена.`,
                    { userAgent: headers['user-agent'] },
                );
                return { statusCode: 401, body: 'Unauthorized' };
            }
            this.#coordinationUsed = true;
            const accepted = await this.#deliveryDedup.accept(adapter, query, body);
            if (accepted && 'duplicate' in accepted) {
                // Повтор доставки: подтверждение протокола или ответ-отказ
                // (предел ожидания истёк без разрешения раннего ack).
                return accepted.respond ?? { statusCode: 200, body: 'ok' };
            }
            delivery = accepted;
        }

        let serverError = false;
        try {
            const result = await this.#runRequest(appType, query, auth, clientIp);
            return { statusCode: result === 'notFound' ? 404 : 200, body: result };
        } catch (error) {
            if (error instanceof BotBadRequestError) {
                // См. webhookHandle: некорректный запрос платформы — это 400, не 500.
                return { statusCode: 400, body: 'Bad Request' };
            }
            this.#appContext.logError(
                `Bot:webhookEvent(): Произошла ошибка при обработке запроса для платформы "${appType}": ${
                    error instanceof Error ? error.message : String(error)
                }`,
                { error },
            );
            serverError = true;
            return { statusCode: 500, body: 'Internal Server Error' };
        } finally {
            const finished = this.#finishDelivery(delivery, !serverError);
            if (isPromise(finished)) {
                await finished;
            }
        }
    }

    /**
     * Приводит тело serverless-события к строке и исходным байтам.
     *
     * @param data Строка, `Buffer` или уже разобранный объект
     * @returns Тело для JSON/подписи; `null` — тело отсутствует
     */
    #readWebhookEventBody(
        data: string | Buffer | object | null,
        needBuffer: boolean,
    ): { body: string | object; text: string; buffer: Buffer | null } | null {
        if (data === null) {
            return null;
        }
        if (typeof data === 'string') {
            return {
                body: data,
                text: data,
                buffer: needBuffer ? Buffer.from(data, 'utf8') : null,
            };
        }
        if (Buffer.isBuffer(data)) {
            const text = data.toString('utf8');
            return { body: text, text, buffer: data };
        }
        const text = JSON.stringify(data);
        return {
            body: data,
            text,
            buffer: needBuffer ? Buffer.from(text, 'utf8') : null,
        };
    }

    /**
     * Оставляет в заголовках ingress только строковые значения: serverless
     * transport может положить туда массивы или служебные объекты.
     *
     * @param headers Нормализованные заголовки события
     * @returns Заголовки в формате `IncomingHttpHeaders`
     */
    #toIngressHeaders(headers: Record<string, unknown>): IncomingHttpHeaders {
        const result: IncomingHttpHeaders = {};
        for (const [name, value] of Object.entries(headers)) {
            if (typeof value === 'string') {
                result[name] = value;
            } else if (Array.isArray(value)) {
                result[name] = value.filter((item): item is string => typeof item === 'string');
            }
        }
        return result;
    }

    /**
     * Запускает встроенный HTTP-сервер на указанном хосте и порте для приёма webhook-запросов
     * от поддерживаемых платформ. Сервер использует нативный `http.createServer`.
     *
     * Метод возвращает экземпляр `http.Server`, что позволяет, например, корректно
     * остановить сервер или добавить обработчики событий (`'listening'`, `'error'` и т.д.).
     *
     * Если требуется интеграция с фреймворком (например, Express, Fastify и др.),
     * рекомендуется использовать {@link webhookHandle} как middleware-обработчик.
     *
     * @see webhookHandle
     *
     * @param {string} hostname - Имя хоста
     * @param {number} port - Порт
     * @param responseCb - Callback, для пользовательской обработки ответа пользователю. Стоит использовать в том случае, если есть необходимость переопределить стандартный ответ фреймворка.
     * @returns {Server} Экземпляр http.Server для управления сервером
     * @throws {Error} Если начат close(): для нового запуска нужен новый Bot.
     *
     * @example
     * ```ts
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
        if (this.#closing) {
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
        if (this.#closing) {
            return Promise.reject(
                new Error('Bot закрывается: запуск long polling запрещён. Создайте новый Bot.'),
            );
        }
        this.#pollingRunner ??= new PollingRunner(
            this.#appContext,
            (appType, update) => this.#runRequest(appType, update, null, undefined),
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

    async #gracefulShutdown(): Promise<void> {
        this.#appContext.log('Получен сигнал завершения. Выполняется graceful shutdown...');

        try {
            await this.close();
        } catch (err) {
            // Если БД-адаптер или плагин не смог закрыться, это не должно блокировать выход.
            // Иначе процесс зависнет и не ответит на SIGTERM (например, в Docker).
            this.#appContext.logError('Ошибка при graceful shutdown (close):', {
                error: err as Error,
            });
        }
        try {
            this.#appContext.command.clearCommands();
            this.#appContext.command.clearSteps();
            Text.clearCache();
        } catch (err) {
            this.#appContext.logError('Ошибка при graceful shutdown (cleanup):', {
                error: err as Error,
            });
        }

        this.#appContext.log('Graceful shutdown завершён.');
        // Принудительный выход — только страховка на случай, если event loop продолжают
        // держать чужие дескрипторы (плагины, БД-драйверы): при чистом цикле процесс
        // завершится сам, не дожидаясь таймаута (таймер unref'нут).
        this.#shutdownSignals.armForceExit(GRACEFUL_FORCE_EXIT_TIMEOUT);
    }

    /**
     * Подключается к БД заранее, не дожидаясь первого запроса: `connect()` DB-адаптера,
     * затем `ensureSchema()` со встроенными таблицами и `appConfig.dbTables` — тот же путь,
     * что ядро проходит на первом запросе. Нужен там, где входящих запросов нет: задачи cron,
     * скрипты миграции, рассылки из отдельного процесса. После него {@link close} закрывает БД,
     * а первый запрос не подключается повторно.
     *
     * @returns `true`, если подключение установлено (или уже было); `false`, если DB-адаптер
     *   не подключён или база недоступна (причина — в логе)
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
    public async connect(): Promise<boolean> {
        const dbAdapter = this.#appContext.database.adapter;
        return dbAdapter ? (await this.#getDbAdapter(dbAdapter)) !== undefined : false;
    }

    /**
     * Корректно завершает работу встроенного HTTP-сервера (если он был запущен через {@link start})
     * и long polling (если он был запущен через {@link startPolling}).
     * Ожидает завершения всех текущих запросов, освобождает сетевые ресурсы и отменяет
     * все активные асинхронные операции, связанные с жизненным циклом приложения.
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
     *    но не отменяет завершение остальных;
     * 6. очищаются memory-сессии и закрывается БД (`destroy()` DB-адаптера).
     *
     * Асинхронный `destroy()` плагина, который никогда не завершится, удержит и `close()`:
     * встроенного предела ожидания нет. Страховочный таймер graceful shutdown включается
     * только после завершения очистки и не ограничивает время выполнения `destroy()`.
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
            // Graceful shutdown может взвести страховку выхода после drain.
            this.#shutdownSignals.remove();
            return this.#closePromise;
        }
        return (this.#closePromise ??= this.#closeImpl());
    }

    async #closeImpl(): Promise<void> {
        // Флаг закрытия — синхронно, до любых await: входящие вебхуки и прямой
        // run() отказываются немедленно, пока идут остановка источников и дрейн.
        this.#closing = true;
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
        while (this.#operations.size > 0 || this.#activeOperations > 0) {
            if (this.#operations.size > 0) {
                await Promise.allSettled([...this.#operations]);
            }
            if (this.#activeOperations > 0) {
                await new Promise<void>((resolve) => {
                    this.#onOperationsDrained = resolve;
                });
            }
        }
        await this.#appContext.ensureDiagnosticsIfCreatedFlush();
        // Провайдеры координации освобождаются до clearUse и закрытия БД:
        // внешняя реализация может пользоваться тем же DB-адаптером.
        await this.#destroyCoordination();
        // Удаляем обработчики сигналов
        this.#shutdownSignals.remove();
        // Также необходимо почистить все подключенные плагины.
        this.clearUse();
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
        for (const provider of [this.#turnQueue, this.#deliveryDedup]) {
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

    /** Подписывает на безопасные диагностические события; сбор включается конфигурацией.
     * @param handler Обработчик, промис отслеживается до close(). @returns Отписка.
     * @example `const off = bot.onDiagnostic(event => console.log(event.name));`
     */
    public onDiagnostic(
        handler: (event: ISafeDiagnosticEvent) => void | Promise<void>,
    ): () => void {
        return this.#appContext.ensureDiagnostics().subscribe(handler);
    }

    /** Подписывает на ошибки, сохраняя стандартную обработку ответа.
     * @param handler Доверенный обработчик; для внешних систем используйте safeError. @returns Отписка.
     * @example `bot.onError(report => console.error(report.safeError));`
     */
    public onError(handler: (report: IErrorReport) => void | Promise<void>): () => void {
        return this.#appContext.ensureDiagnostics().onError(handler);
    }

    /** Подписывает на медленные запросы.
     * @param handler Получатель времени и контекста. @returns Отписка.
     * @example `bot.onSlowRequest(report => console.log(report.totalMs));`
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
     * стадии прежним набором.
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
     * Если платформа не поддерживает возможность начать диалог самостоятельно, то вернется false
     *
     * Метод адресует личный диалог: тему (`threadId`) контроллера текущего запроса он не наследует.
     * Отправка в конкретный чат или тему — {@link Bot.sendTo}.
     * @param userId Ид пользователя, которому нужно отправить сообщение
     * @param controllerOrText Текст, сообщение `{ text, tts?, buttons? }` ({@link ISendMessage}) или контроллер —
     *   для карточек, звуков и всего, что не умещается в сообщение
     * @param platform Платформа, на которую необходимо отправить запрос
     * @returns {Promise<unknown>} `'ok'` у встроенных чат-платформ (формат зависит от адаптера) либо `false`:
     * платформа отклонила отправку (ошибка API, сеть, таймаут — причина в логе), не зарегистрирована
     * или не поддерживает проактивную отправку
     *
     * @example
     * ```ts
     * import { T_TELEGRAM } from 'umbot/plugins';
     *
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
     * {@link Bot.sendTo} с опцией `replyTo`. Поддерживается адаптерами платформ
     * с нативным reply (Telegram `reply_parameters`); на остальных
     * сообщение уходит без цитирования.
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
     * Неподдерживающая платформа получает исключение {@link BotUnsupportedError} —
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
     * Неподдерживающая платформа получает исключение {@link BotUnsupportedError}.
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
     * Платформа без capability получает исключение {@link BotUnsupportedError}:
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
     * Создаёт обновляемый ответ: один пост + правки вместо потока отдельных
     * сообщений. `append`/`update` копят текст в буфере, платформа видит его не
     * чаще `updateIntervalMs` (по умолчанию 2000 мс); `finish()` доставляет
     * последний текст и возвращает {@link IMessageRef}. Потоку можно передать
     * `AbortSignal`: после отмены новые эффекты не выполняются, «печатает» гаснет.
     *
     * На платформе без capability `editMessage` (Viber, голосовые) включается
     * buffered fallback: текст копится и уходит одним сообщением в `finish()`;
     * индикатор «печатает» работает, если у адаптера есть `sendTyping`.
     * Отправлять каждый токен отдельным сообщением метод не умеет сознательно.
     *
     * @param destinationOrController Адрес (`platform` обязательно, далее `chatId`/`userId`)
     *   или контроллер текущего запроса — адрес берётся из него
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
