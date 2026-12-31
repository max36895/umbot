/**
 * Контекст приложения: конфигурация, токены, реестры, логгер и метрики.
 * Обычно создаётся фреймворком внутри Bot; доступ к рабочему экземпляру —
 * через `bot.getAppContext()`. Публичный конструктор позволяет создать
 * контекст в тестах и собственных интеграциях без `Bot`.
 *
 * Здесь живёт всё, что нужно приложению: настройки самого приложения и платформ,
 * подключённые плагины, база данных, логгер и метрики. Контекст общий для
 * всех запросов, поэтому настройки задают до первого запроса, а не во время обработки.
 *
 * @example
 * ```ts
 * import { Bot } from 'umbot';
 * const bot = new Bot();
 * // Доступ к контексту — через getAppContext()
 * const appContext = bot.getAppContext();
 * // Настройка конфигурации
 * appContext.setAppConfig({
 *   error_log: './logs',
 *   json: './data',
 *   isLocalStorage: true,
 *   // База данных опциональна
 *   db: {
 *     host: 'localhost',
 *     database: 'bot_db',
 *     user: 'admin',
 *     pass: 'password'
 *   }
 * });
 *
 * // Настройка параметров
 * appContext.setPlatformParams({
 *   welcome_text: 'Привет! Чем могу помочь?',
 *   help_text: 'Список доступных команд: ...',
 *   intents: [
 *     {
 *       name: 'greeting',
 *       slots: ['привет', 'здравствуй'],
 *       is_pattern: false
 *     },
 *     {
 *       name: 'numbers',
 *       slots: ['\\b\\d{3}\\b'],
 *       is_pattern: true // Явно указываем, что используем регулярное выражение
 *     }
 *   ]
 * });
 * ```
 */
import { DatabaseLifecycle } from './utils/DatabaseLifecycle';
import { IDatabaseAdapter, IDatabaseInfo, IPlatform } from './interfaces/IBot';
import { ILogger } from './interfaces/ILogger';
import {
    IAppConfig,
    IAppParam,
    TAppMode,
    THttpClient,
    IDir,
    TAppPlugin,
    IAppDB,
} from './interfaces/IAppContext';

import { CommandReg, ICommandParam, IGroupData, IStepParam } from './utils/CommandReg';
import { DELIVERY_CACHE_SIZE, DELIVERY_RESPONSE_BUDGET_DEFAULT } from './utils/DeliveryDedup';
import { escapeLogText } from './utils/logText';
import { isPositiveTimerDelay } from './utils/promise';
import { DEFAULT_SHUTDOWN_TIMEOUT_MS } from './utils/ShutdownSignals';
import { IEnvConfig, loadEnvFile } from '../utils/EnvConfig';
import { saveData, safeStringify } from '../utils';
import { redactUrlsInText } from '../utils/standard/redact';
import { isRegex } from '../utils/standard/RegExp';
import {
    WELCOME_INTENT_NAME,
    WELCOME_INTENT_SLOTS,
    HELP_INTENT_NAME,
    HELP_INTENT_SLOTS,
} from './constants';
import * as process from 'node:process';
import { join } from 'node:path';
import { rename, stat } from 'node:fs/promises';
import { Diagnostics } from './utils/diagnostics/Diagnostics';
import { CommandGuards } from './utils/CommandGuards';
import type { TBeforeCommandCb } from './interfaces/ICommandGuard';
import type { BotController } from '../controller/BotController';

/**
 * Тип платформы: Автоопределение
 */
export const T_AUTO = 'auto';

const regBot = /bot\d+:[A-Za-z0-9_-]{35,}/g;
// «Голый» токен Telegram <bot_id>:<хвост> — regBot требует префикс "bot"
// и ловит его только внутри URL API.
const regTelegramBare = /\b\d{6,12}:[A-Za-z0-9_-]{34,}\b/g;
// Сервисный токен VK — vk1.a.<payload>, с точками.
const regVk = /\bvk1\.a\.[A-Za-z0-9_-]{20,}/g;
// JWT (Сбер SmartApp, OAuth-провайдеры): три base64url-сегмента через точку.
const regJwt = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g;
// Значения под «говорящими» ключами в JSON-подобных строках. Двоеточие — вне
// захватываемой группы, чтобы паттерн срабатывал на обычном JSON.
// password/pass — конфигурация БД попадает в логи в текстовой форме
// ("pass":"hunter2"), а не только как metadata-ключи.
const regVk2 =
    /("(?:access_token|client_secret|vk_confirmation_token|sber_token|oauth|api_key|api-key|private_key|password|pass)"|client_secret|vk_confirmation_token|sber_token|oauth|api_key|api-key|private_key|password|pass)\s*:\s*"([^"]{8,})"/g;
const regToken = /"[A-Za-z0-9+/=]{30,256}"/g;
// Произвольные «токеноподобные» строки. Порог 40: реальный токен Viber —
// ~46 hex-символов. Дефис/underscore разрешены внутри, но не по краям.
const regToken2 = /\b[A-Za-z0-9](?:[A-Za-z0-9_-]{38,254})[A-Za-z0-9]\b/g;
// Токен Яндекс OAuth (Алиса): y0_A... / y1_A... — короче, чем берёт regToken2.
const regYandexOAuth = /\by[01]_[A-Za-z0-9_-]{20,}\b/g;
// UUID (MAX и другие платформы): 8-4-4-4-12 hex с дефисами; каждый сегмент
// короче порога regToken2.
const regUuid = /\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g;
// Api-Key Yandex SpeechKit — ровно 32 hex-символа, короче порога regToken2.
const regApiKey = /\b[A-Fa-f0-9]{32}\b/g;
// IAM-токен Яндекса (yc CLI, Cloud Functions, serverless-деплой из CLI):
// сегментный формат t1.<base64url>.<base64url> — точки не дают regToken2
// (он требует непрерывную строку 38+ символов) захватить токен целиком.
const regYandexIam = /\bt1\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g;

/**
 * Ключи метаданных, значение которых маскируется целиком независимо от формата.
 * Формат токенов у платформ меняется, а имя поля — нет.
 *
 * `pass` с границей слова — иначе ключ `pass` из конфигурации БД
 * (`db: {host, user, pass}`) не покрывался.
 */
const SECRET_KEY_PATTERN =
    /token|secret|password|passwd|pass\b|api[_-]?key|private[_-]?key|authorization|^(?:set-)?cookie$|response[_-]?url|credential|access[_-]?key|client[_-]?secret|hash[_-]?salt|(?:^|[_-])salt(?:$|[_-])/i;

// response_url — bearer-секрет; путь не должен попадать в метрики HTTP-клиента.
const regSlackResponseUrl = /https:\/\/hooks\.slack\.com\/actions\/[^\s"'<>]+/g;
const regSlackToken = /\bxox[baprs]-[A-Za-z0-9-]+/g;

const PATTERNS = [
    {
        regex: regSlackResponseUrl,
        minLength: 33,
        replacement: 'https://hooks.slack.com/actions/***',
    },
    { regex: regSlackToken, minLength: 6, replacement: 'xox*-***' },
    { regex: regBot, minLength: 40, replacement: 'bot***' },
    { regex: regTelegramBare, minLength: 41, replacement: '***' },
    { regex: regVk, minLength: 26, replacement: 'vk1.a.***' },
    { regex: regJwt, minLength: 29, replacement: '***' },
    { regex: regYandexOAuth, minLength: 23, replacement: '***' },
    { regex: regYandexIam, minLength: 24, replacement: 't1.***' },
    { regex: regUuid, minLength: 36, replacement: '***' },
    { regex: regApiKey, minLength: 32, replacement: '***' },
    {
        regex: regVk2,
        minLength: 15,
        replacement: '$1:"***"',
    },
    { regex: regToken, minLength: 32, replacement: '"***"' },
    { regex: regToken2, minLength: 40, replacement: '***' },
];

const ERROR_LOG_FIELDS = [
    'name',
    'message',
    'stack',
    'code',
    'errno',
    'syscall',
    'cause',
    'errors',
] as const;

// Повторные ссылки в AggregateError могут сделать развёрнутое дерево намного больше исходного.
const LOG_ERROR_VALUE_LIMIT = 256;

/** Сохраняет точность bigint при записи встроенного лога в JSON. */
function stringifyLog(data: unknown, space?: string): string {
    return safeStringify(
        data,
        (_key, value) => (typeof value === 'bigint' ? value.toString() : value),
        space,
    );
}

interface IErrorLogBudget {
    remaining: number;
}

/**
 * Сколько подряд неудачных попыток записи файловых логов допускается
 * до срабатывания защиты и паузы.
 */
const LOG_STORAGE_MAX_FAILURES = 3;

/**
 * Длительность паузы записи файловых логов после срабатывания защиты, мс.
 * В течение паузы накопленные записи отбрасываются: недоступный диск
 * (read-only ФС в serverless, отсутствие прав) за это время доступнее не станет.
 */
const LOG_STORAGE_PAUSE_MS = 60_000;

/** Записывает JSON, сериализованный вызывающим кодом. */
export function saveJsonFile(
    config: Pick<IAppConfig, 'json'>,
    fileName: string,
    json: string,
    onError: Parameters<typeof saveData>[3],
): Promise<boolean> {
    return saveData(
        { path: config.json || join(__dirname, '..', '..', 'json'), fileName },
        json,
        undefined,
        onError,
    );
}

/**
 * Размер файла лога (error.log / warn.log), после которого он переименовывается в `<имя>.1`.
 * Итого на диске не больше двух файлов на каждый лог.
 */
const LOG_FILE_MAX_SIZE = 10 * 1024 * 1024;

interface IErrWarnData {
    errors: string[];
    warnings: string[];
    timeout: ReturnType<typeof setTimeout> | null;
}

/**
 * Режим приложения по умолчанию: `strict_prod` при `NODE_ENV=production`, иначе `dev`.
 * @returns Режим, который действует, пока не вызван `setAppMode()`
 */
function getDefaultAppMode(): TAppMode {
    return process.env.NODE_ENV === 'production' ? 'strict_prod' : 'dev';
}

/**
 * Контекст приложения: конфигурация, реестры, логгер, БД и диагностика.
 * Создаётся Bot и доступен через `bot.getAppContext()`; отдельный экземпляр
 * может использоваться в тестах или собственной интеграции без `Bot`.
 *
 * @remarks
 * Разработчикам обычно НЕ нужно создавать экземпляры этого класса напрямую.
 * Вместо этого используйте методы класса {@link Bot}:
 * - `bot.getAppContext()` - получить доступ к контексту
 * - `bot.setAppConfig()` - настроить конфигурацию
 * - `bot.setPlatformParams()` - настроить параметры платформ
 *
 * Этот класс содержит:
 * - Конфигурацию приложения (IAppConfig)
 * - Параметры платформ (IAppParam)
 * - Регистрацию команд и интентов
 * - Логирование и метрики
 * - Подключение к БД
 *
 * @example
 * ```ts
 * import { Bot } from 'umbot';
 *
 * // AppContext создаётся самим Bot:
 * const bot = new Bot();
 * const appContext = bot.getAppContext(); // если нужен прямой доступ
 * ```
 *
 * @group Основное
 */
export class AppContext<TDbInfo = IDatabaseInfo, TQuery = unknown> {
    #commandGuards: CommandGuards | null = null;
    #blockedCommands: WeakSet<BotController> | null = null;

    /** Отмечает отказ, не удерживая завершённый запрос в памяти. @internal */
    markCommandBlocked(controller: BotController): void {
        (this.#blockedCommands ??= new WeakSet()).add(controller);
    }

    /** Итог проверки для хуков turn. @internal */
    wasCommandBlocked(controller: BotController): boolean {
        return this.#blockedCommands?.has(controller) ?? false;
    }

    /** Позволяет повторную проверку того же контроллера. @internal */
    resetCommandBlocked(controller: BotController): void {
        this.#blockedCommands?.delete(controller);
    }

    /** Реестр проверок выбранной команды; без подписчиков отсутствует. @internal */
    get commandGuards(): CommandGuards | null {
        return this.#commandGuards;
    }

    /** Подключает проверку команды и возвращает отписку. @internal */
    addCommandGuard(handler: TBeforeCommandCb, platform?: string): () => void {
        const registry = (this.#commandGuards ??= new CommandGuards());
        const remove = registry.add(handler, platform);
        return () => {
            remove();
            if (registry.size === 0 && this.#commandGuards === registry) {
                this.#commandGuards = null;
            }
        };
    }

    /** Удаляет проверки вместе с остальными расширениями Bot. @internal */
    clearCommandGuards(): void {
        this.#commandGuards = null;
    }

    /**
     * Реестр подключённых платформ: ключ — `platformName`, значение — адаптер.
     * Заполняется `bot.use()` и `init()` адаптера; вручную не редактируется.
     */
    platforms: IPlatform<TQuery> = {};

    /**
     * Реестр слотов плагинов (`i18n`, `nlu`, `regExp` и произвольные).
     * Заполняется плагинами в `init()`; см. {@link TAppPlugin}.
     */
    plugins: TAppPlugin = {};
    /** @internal Координация подключения и закрытия адаптеров этого контекста. */
    readonly databaseLifecycle = new DatabaseLifecycle(this);

    /**
     * Подключение к БД: активный адаптер, данные подключения и флаг успешного
     * `connect()`. Пустой объект — база не подключена.
     */
    database: {
        /**
         * Адаптер для работы с базой данных
         */
        adapter?: IDatabaseAdapter;
        /**
         * Данные, необходимые адаптеру для работы
         */
        databaseInfo?: TDbInfo;
        /**
         * Флаг, определяющий, успешно ли подключился метод connect адаптера базы данных
         */
        isSendConnect?: boolean;
    } = {};

    #errWarnData: IErrWarnData = {
        errors: [],
        warnings: [],
        timeout: null,
    };

    /**
     * Последняя запущенная запись файловых логов: следующая запись ждёт её (см. #saveErrorData).
     */
    #logWrite: Promise<void> = Promise.resolve();

    /**
     * Счётчик подряд идущих неудачных попыток записи файловых логов.
     * Часть защиты от недоступного хранилища (см. #writeErrorData).
     */
    #logStorageFailCount = 0;

    /**
     * Момент времени (мс), до которого запись файловых логов приостановлена
     * после серии сбоев. 0 — пауза не активна.
     */
    #logStoragePausedUntil = 0;

    /** @internal Активный сервис; null сохраняет короткий выключенный путь. */
    public diagnostics: Diagnostics | null = null;
    #diagnosticsService: Diagnostics | undefined;
    #diagnosticsSubscribeWarned = false;
    #diagnosticLoggerWarnAt = Number.NEGATIVE_INFINITY;

    /** @internal Создаёт сервис для подписок, не включая диагностику. */
    public ensureDiagnostics(): Diagnostics {
        if (this.appConfig.diagnostics?.enabled !== true && !this.#diagnosticsSubscribeWarned) {
            this.#diagnosticsSubscribeWarned = true;
            this.logWarn(
                'AppContext: подписка на диагностику при выключенном diagnostics.enabled не получает событий; включите diagnostics.enabled: true в конфигурации приложения.',
            );
        }
        return (this.#diagnosticsService ??= new Diagnostics(
            this,
            (text) => this.#maskDiagnosticText(text),
            (name, value, labels) => this.#writeMetric(name, value, labels),
        ));
    }

    /** @internal Дожидается хуков, если сервис создавался. */
    public async ensureDiagnosticsIfCreatedFlush(): Promise<void> {
        await this.#diagnosticsService?.flush();
    }

    #logErrorBind = this.logError.bind(this);

    /**
     * Менеджер регистрации команд, шагов и событий (CommandReg).
     * Сами команды — через геттер `command.commands`, шаги — `command.steps`.
     */
    public command: CommandReg = new CommandReg(
        {
            warn: this.logWarn.bind(this),
            error: this.#logErrorBind,
        },
        this.plugins,
    );

    /**
     * Получение всех зарегистрированных команд
     */
    public get commands(): Map<string, ICommandParam> {
        return this.command.commands;
    }

    /**
     * Получение всех зарегистрированных шагов
     */
    public get steps(): Map<string, IStepParam> {
        return this.command.steps;
    }

    /**
     * Получение всех зарегистрированных команд, которые распределены по группам.
     * В группу добавляются только команды с регулярными выражениями.
     * Группы используются для оптимизации поиска нужной команды
     */
    public get regexpGroup(): Map<string, IGroupData> {
        return this.command.regexpGroup;
    }

    /**
     * Переменные окружения
     */
    #envVars: IEnvConfig | undefined;

    /**
     * Флаг: кэш `#envVars` заполнен тихим чтением process.env без настроенного env.
     * Такой кэш не должен прятать явно указанный env-файл при повторном вызове.
     */
    #envVarsFromSilentEnv = false;

    /**
     * Путь env-файла, из которого заполнен текущий кэш `#envVars`.
     * Смена `appConfig.env` с одного файла на другой перечитывает файл,
     * а не удерживает кэш первого пути.
     */
    #envVarsPath: string | null = null;

    /**
     * Кастомный logger приложения
     */
    #logger: ILogger | null = null;
    #warnedAckTimeout = false;

    /**
     * Кэш значения usedMetric: геттер считается при смене логгера, а не на каждом
     * запросе (используется в горячем пути несколько раз за запрос).
     */
    #usedMetricCache: boolean = false;

    /**
     * Текущая конфигурация приложения.
     *
     * Заполнена значениями по умолчанию (`IAppConfig`); `memorySession`,
     * `turnConcurrency`, `conversationKey` и `diagnostics` остаются `undefined`,
     * пока их не задать. Изменяйте через `setAppConfig()`, чтобы обновились
     * токены, env и диагностика; `tokens` содержит секреты — не сериализуйте
     * объект целиком.
     *
     * Подробнее — `https://www.maxim-m.ru/docs/umbot/v-3.2/guides/configuration`.
     */
    public appConfig: Required<
        Omit<IAppConfig, 'memorySession' | 'turnConcurrency' | 'conversationKey' | 'diagnostics'>
    > &
        Pick<IAppConfig, 'memorySession' | 'turnConcurrency' | 'conversationKey' | 'diagnostics'> =
        {
            // 0 — deadline-подтверждение вебхука отключено
            webhookAckTimeout: 0,
            shutdownTimeoutMs: DEFAULT_SHUTDOWN_TIMEOUT_MS,
            // 10 000 — окно дедупликации не меньше минуты примерно до 165 запросов/с
            deliveryDedupSize: DELIVERY_CACHE_SIZE,
            // 16 МиБ — ответы с содержимым для повторов; 0 отключает их сохранение
            deliveryDedupResponseBytes: DELIVERY_RESPONSE_BUDGET_DEFAULT,
            // 'text' — человекочитаемый вывод; 'json' — для агрегаторов
            logFormat: 'text',
            // Ошибка middleware останавливает обработку и отдаёт 200; 'fail' пробрасывает её наружу
            middlewareErrorMode: 'skip',
            // 5000 — асинхронный NLU не должен держать turn дольше; 0 отключает таймаут
            nluTimeoutMs: 5000,
            // «Печатает» показывает только разработчик (bot.typing/bot.streaming)
            autoTyping: false,
            error_log: join(process.cwd(), 'logs'),
            json: join(process.cwd(), 'json'),
            db: { host: '', user: '', pass: '', database: '' },
            dbTables: [],
            isLocalStorage: false,
            tokens: {},
            env: '',
        };

    /**
     * Параметры приложения
     */
    public platformParams: IAppParam = {
        isAuthUser: false,
        welcome_text: 'Текст приветствия',
        help_text: 'Текст помощи',
        empty_text: 'Извините, но я вас не понимаю',
        intents: [
            { name: WELCOME_INTENT_NAME, slots: WELCOME_INTENT_SLOTS },
            { name: HELP_INTENT_NAME, slots: HELP_INTENT_SLOTS },
        ],
        utm_text: '',
    };

    /**
     * Кастомный HTTP-клиент для запросов фреймворка, кроме защищённой загрузки вложений.
     * По умолчанию используется глобальный `fetch`.
     * Вы можете заменить его на любой совместимый клиент (например, axios, undici, got),
     * реализующий интерфейс:
     * ```ts
     * (input: URL | string | Request, init?: RequestInit) => Promise<Response>
     * ```
     * Это позволяет:
     * - добавлять retry-логику, таймауты, circuit breaker;
     * - внедрять tracing, метрики или логирование всех запросов;
     * - мокать сетевые вызовы в тестах;
     * - использовать альтернативные HTTP-библиотеки.
     * @example
     * ```ts
     * import { Bot } from 'umbot';
     *
     * const bot = new Bot();
     * const appContext = bot.getAppContext();
     * appContext.httpClient = async (input, init) => {
     *   // Свой предел транспорта; входящий signal несёт бюджет Request и отмену.
     *   const timeout = AbortSignal.timeout(5000);
     *   const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
     *   return fetch(input, { ...init, signal });
     * };
     * ```
     */
    public httpClient: THttpClient = global.fetch;

    /**
     * Доверенный транспорт файлов, которые бот скачивает по URL. Без него загрузчик сам проверяет
     * адрес соединения. Заменяйте только клиентом, который проверяет назначение,
     * соблюдает `signal` и возвращает редиректы без перехода при `redirect: 'manual'`.
     *
     * @example
     * ```ts
     * import { Bot, type THttpClient } from 'umbot';
     *
     * declare const trustedEgress: THttpClient;
     * const context = new Bot().getAppContext();
     * context.attachmentHttpClient = trustedEgress;
     * ```
     */
    public attachmentHttpClient?: THttpClient;

    /**
     * Определяет режим работы приложения.
     *
     * По умолчанию — `dev`, а при `NODE_ENV=production` — `strict_prod` (как Express и
     * сборщики фронтенда переключаются на прод по `NODE_ENV`). Явный `bot.setAppMode()`
     * всегда главнее. Режим по умолчанию определяется при создании контекста, до
     * регистрации команд: strict_prod проверяет регулярные выражения при регистрации.
     */
    public appMode: TAppMode = getDefaultAppMode();

    /**
     * Идентификатор последнего входящего запроса. Заполняется middleware `requestId()`
     * и нужен для сквозного трейсинга: связать логи, записанные вне обработки запроса
     * (где нет доступа к `BotController`), с последним обработанным запросом.
     *
     * @example
     * ```ts
     * import { Bot } from 'umbot';
     * import { requestId } from 'umbot/middleware';
     *
     * const bot = new Bot();
     * bot.use(requestId());
     * // после обработки запроса:
     * console.log(bot.getAppContext().lastRequestId); // '3f8c...-...'
     * ```
     */
    public lastRequestId: string | undefined;

    /**
     * Создаёт контекст приложения. При `NODE_ENV=production` сразу включает строгую
     * проверку регулярных выражений (режим `strict_prod`).
     *
     * @example
     * ```ts
     * // NODE_ENV=production node dist/index.js
     * const appContext = new AppContext();
     * appContext.appMode; // 'strict_prod'
     * ```
     */
    public constructor() {
        this.command.strictMode = this.appMode === 'strict_prod';
    }

    /**
     * Сбрасывает буфер логов и закрывает DB-адаптер контекста.
     *
     * Платформы, плагины, очередь и провайдеры координации не останавливает:
     * полное завершение выполняет `bot.close()`, который вызывает этот метод
     * последним. Напрямую вызывайте, только если контекст используется без `Bot`.
     *
     * @returns {Promise<void>} Завершается после записи логов и `destroy()` DB-адаптера
     *
     * @example
     * ```ts
     * import { Bot } from 'umbot';
     *
     * const appContext = new Bot().getAppContext();
     * await appContext.close(); // сохраняет буфер логов и закрывает DB-адаптер
     * ```
     */
    public async close(): Promise<void> {
        await this.#saveErrorData();
        await this.databaseLifecycle.close();
    }

    /**
     * Установка всех токенов из переменных окружения или параметров
     * @param {boolean} [overwrite=true] - Перезаписывать ли уже заданные токены.
     * `false` используется для фонового чтения process.env, чтобы не затереть
     * токены, которые пользователь явно задал через конструктор адаптера или `setAppConfig`.
     */
    #setTokens(overwrite: boolean = true): void {
        const envVars = this.#getEnvVars();
        if (envVars) {
            // Не самое хорошее решение, но возможно этот вариант кому-то удобен
            const applyEnvValue = (platformName: string, field: string, value?: string): void => {
                if (!value) {
                    return;
                }
                this.appConfig.tokens[platformName] ??= {};
                if (overwrite || this.appConfig.tokens[platformName][field] === undefined) {
                    this.appConfig.tokens[platformName][field] = value;
                }
            };

            applyEnvValue('viber', 'token', envVars.VIBER_TOKEN);
            applyEnvValue('telegram', 'token', envVars.TELEGRAM_TOKEN);
            applyEnvValue('vk', 'token', envVars.VK_TOKEN);
            applyEnvValue('vk', 'confirmation_token', envVars.VK_CONFIRMATION_TOKEN);
            applyEnvValue('vk', 'secret_key', envVars.VK_SECRET_KEY);
            applyEnvValue('max_app', 'token', envVars.MAX_TOKEN);
            applyEnvValue('telegram', 'webhookSecret', envVars.TELEGRAM_WEBHOOK_SECRET);
            applyEnvValue('max_app', 'webhookSecret', envVars.MAX_WEBHOOK_SECRET);
            applyEnvValue('marusia', 'token', envVars.MARUSIA_TOKEN);
            applyEnvValue('alisa', 'token', envVars.ALISA_TOKEN || envVars.YANDEX_TOKEN);
            // Токен SmartApp адаптеру не нужен (подписи у Сбера нет), но CLI
            // генерирует SMARTAPP_TOKEN — он должен попадать в конфиг, а не отбрасываться.
            applyEnvValue('smart_app', 'token', envVars.SMARTAPP_TOKEN);

            // SpeechKit отвечает за TTS в чат-платформах Telegram, VK и Max,
            // поэтому один токен раскладывается сразу по трём платформам.
            applyEnvValue('telegram', 'speech_kit_token', envVars.SPEECH_KIT_TOKEN);
            applyEnvValue('vk', 'speech_kit_token', envVars.SPEECH_KIT_TOKEN);
            applyEnvValue('max_app', 'speech_kit_token', envVars.SPEECH_KIT_TOKEN);
        }
    }

    /**
     * Собирает конфигурацию окружения из process.env: токены платформ и настройки БД.
     * Вынесено из `#getEnvVars`, чтобы деструктуризация не раздувала метод.
     * @returns Объект с переменными окружения (пустой, если process.env недоступен)
     */
    #readEnvFromProcess(): IEnvConfig {
        if (!process.env) {
            return {};
        }
        const {
            // Получаем токен для viber
            VIBER_TOKEN,
            // Получаем токен для telegram
            TELEGRAM_TOKEN,
            // Получаем токен для vk
            VK_TOKEN,
            // Получаем токен для max
            MAX_TOKEN,
            // Секреты вебхуков Telegram и MAX (включают проверку подписи)
            TELEGRAM_WEBHOOK_SECRET,
            MAX_WEBHOOK_SECRET,
            // Получаем токен для подтверждения vk
            VK_CONFIRMATION_TOKEN,
            // Получаем секретный ключ VK Callback API
            VK_SECRET_KEY,
            // Получаем токен для маруси
            MARUSIA_TOKEN,
            // Получаем токен для Сбер SmartApp (генерируется CLI в .env)
            SMARTAPP_TOKEN,
            // Получаем токен для работы с api яндекса (каноническое имя)
            ALISA_TOKEN,
            // Устаревшее имя токена Алисы — сохранено для обратной совместимости
            YANDEX_TOKEN,
            // Получаем токен Yandex SpeechKit для TTS в чат-платформах
            SPEECH_KIT_TOKEN,
            // Получаем хост для подключения к базе
            DB_HOST,
            // Получаем имя пользователя для подключения к базе
            DB_USER,
            // Получаем пароль пользователя для подключения к базе
            DB_PASSWORD,
            // Получаем имя базы данных
            DB_NAME,
        } = process.env;
        // exactOptionalPropertyTypes: поля заполняем только реально существующими
        // значениями, undefined-поля не добавляем.
        const env: Record<string, string> = {};
        for (const [key, value] of Object.entries({
            VIBER_TOKEN,
            TELEGRAM_TOKEN,
            VK_TOKEN,
            MAX_TOKEN,
            TELEGRAM_WEBHOOK_SECRET,
            MAX_WEBHOOK_SECRET,
            VK_CONFIRMATION_TOKEN,
            VK_SECRET_KEY,
            MARUSIA_TOKEN,
            SMARTAPP_TOKEN,
            ALISA_TOKEN,
            YANDEX_TOKEN,
            SPEECH_KIT_TOKEN,
            DB_HOST,
            DB_USER,
            DB_PASSWORD,
            DB_NAME,
        })) {
            if (value !== undefined) {
                env[key] = value;
            }
        }
        return env as IEnvConfig;
    }

    /**
     * Возвращает объект с настройками окружения
     * @param {string|null|undefined} envPath - Путь к файлу окружения, `'local'` для чтения
     * из process.env или `null`, чтобы принудительно прочитать process.env без настроенного env.
     * Если параметр не передан, используется `appConfig.env`.
     */
    #getEnvVars(envPath: string | null | undefined = undefined): IEnvConfig | undefined {
        const resolvedPath = envPath === undefined ? this.appConfig?.env : envPath;
        const setEnvFn = (errorMsg: string, silent: boolean = false): void => {
            // Используем доступ к env, чтобы получить токены для Viber, Telegram и других сервисов.
            // Это необходимо для работы с api и базой данных. Используется только в случае,
            // если явно хотят работать с env-файлами.
            const correctEnvValue = this.#readEnvFromProcess();
            let isError = true;
            Object.values(correctEnvValue).forEach((correctEnvValue) => {
                if (correctEnvValue) {
                    isError = false;
                }
            });
            if (isError) {
                // В тихом режиме не ругаемся: переменные просто не заданы,
                // и это нормальная ситуация (например, токены переданы через конструктор адаптера).
                if (!silent) {
                    this.logError('AppContext: ' + errorMsg);
                }
                // Старый env-файл не должен оставаться источником токенов, если
                // новый файл не прочитан и в process.env переменных нет.
                this.#envVars = undefined;
                this.#envVarsFromSilentEnv = silent;
                this.#envVarsPath = null;
            } else {
                this.#envVars = correctEnvValue;
                this.#envVarsFromSilentEnv = silent;
                this.#envVarsPath = null;
            }
        };
        if (resolvedPath === 'local') {
            setEnvFn('Не удалось получить данные из process.env');
            // Возвращаем результаты сразу, чтобы не возникло ситуации, когда пытается прочитать файл local
            return this.#envVars;
        }
        // Кэш от тихого чтения process.env не должен прятать явно указанный
        // env-файл: если env настроен после тихого подхвата или путь сменился
        // на другой файл — читаем файл заново.
        if (
            this.#envVars &&
            this.#envVarsPath === resolvedPath &&
            !(this.#envVarsFromSilentEnv && resolvedPath)
        ) {
            return this.#envVars;
        }
        if (resolvedPath) {
            const res = loadEnvFile(resolvedPath);
            if (res.status) {
                this.#envVars = res.data;
                this.#envVarsFromSilentEnv = false;
                this.#envVarsPath = resolvedPath;
            } else {
                setEnvFn(
                    (res.error as string) + '. Также не удалось получить данные из process.env',
                );
            }
        } else {
            // Env-файл не настроен — пробуем подтянуть токены прямо из process.env.
            // Благодаря этому токены, переданные через `docker run -e` или переменные
            // окружения в serverless-окружении, работают без явного `env: 'local'`.
            setEnvFn('', true);
        }
        return this.#envVars;
    }

    /**
     * Дописывает настройки БД из переменных окружения в конфиг приложения.
     *
     * Пишем в конфиг, только если есть настройки для подключения: существующий
     * `appConfig.db` либо переменные DB_HOST/DB_NAME.
     *
     * @param {IEnvConfig} envVars Загруженные переменные окружения
     */
    #applyEnvDbConfig(envVars: IEnvConfig): void {
        if (!(this.appConfig.db || envVars.DB_HOST || envVars.DB_NAME)) {
            return;
        }
        const dbConfig: IAppDB = {
            host: envVars.DB_HOST || this.appConfig.db?.host || '',
            database: envVars.DB_NAME || this.appConfig.db?.database || '',
        };
        // exactOptionalPropertyTypes: опциональные поля заполняем только
        // реальными значениями, чтобы не протаскивать undefined в конфиг.
        const dbUser = envVars.DB_USER || this.appConfig.db?.user;
        if (dbUser) {
            dbConfig.user = dbUser;
        }
        const dbPass = envVars.DB_PASSWORD || this.appConfig.db?.pass;
        if (dbPass) {
            dbConfig.pass = dbPass;
        }
        if (this.appConfig.db?.options) {
            dbConfig.options = this.appConfig.db.options;
        }
        this.appConfig.db = dbConfig;
    }

    /**
     * Устанавливает конфигурацию приложения.
     *
     * Частичное обновление: переданные поля заменяют текущие, `tokens` и
     * `diagnostics` объединяются по ключам. При заданном `env` токены и настройки
     * БД подхватываются из файла или `process.env`; диагностика пересоздаётся
     * по флагу `enabled`.
     *
     * Лимиты дедупликации читаются при первом использовании (`deliveryDedupSize` —
     * при первой доставке, `deliveryDedupResponseBytes` — при первом ответе
     * с содержимым), поэтому задавайте их до первого запроса. Неверное значение
     * лимита не бросает исключение: подсистема берёт значение по умолчанию
     * и пишет предупреждение.
     *
     * @param {Partial<IAppConfig>} config - Пользовательская конфигурация
     * @returns {void}
     *
     * @example
     * ```ts
     * import { Bot } from 'umbot';
     *
     * const appContext = new Bot().getAppContext();
     * appContext.setAppConfig({ error_log: './logs', json: './data' });
     * ```
     */
    public setAppConfig(config: Partial<IAppConfig>): void {
        const correctConfig: Partial<IAppConfig> = { ...config };
        if (correctConfig.diagnostics) {
            correctConfig.diagnostics = {
                ...this.appConfig.diagnostics,
                ...correctConfig.diagnostics,
                logRateLimit: {
                    ...this.appConfig.diagnostics?.logRateLimit,
                    ...correctConfig.diagnostics.logRateLimit,
                },
            };
            if (
                correctConfig.diagnostics.identifiers === 'hash' &&
                correctConfig.diagnostics.hashSalt === undefined
            ) {
                const salt = process.env.UMBOT_DIAGNOSTICS_SALT;
                if (salt !== undefined) {
                    correctConfig.diagnostics.hashSalt = salt;
                }
            }
        }
        if (correctConfig.tokens) {
            for (const platform of Object.keys(correctConfig.tokens)) {
                this.appConfig.tokens[platform] = {
                    ...this.appConfig.tokens[platform],
                    ...correctConfig.tokens[platform],
                };
            }
            delete correctConfig.tokens;
        }
        this.appConfig = {
            ...this.appConfig,
            ...correctConfig,
        };
        this.diagnostics = this.appConfig.diagnostics?.enabled ? this.ensureDiagnostics() : null;
        const ackTimeout = correctConfig.webhookAckTimeout;
        if (
            !this.#warnedAckTimeout &&
            ackTimeout !== undefined &&
            ackTimeout !== 0 &&
            !isPositiveTimerDelay(ackTimeout)
        ) {
            this.#warnedAckTimeout = true;
            this.logWarn(
                'AppContext: webhookAckTimeout должен быть конечным положительным числом миллисекунд ' +
                    'или 0. Срок раннего подтверждения из конфигурации отключён.',
            );
        }
        if (correctConfig.env) {
            const envVars = this.#getEnvVars(correctConfig.env);
            if (envVars) {
                this.#applyEnvDbConfig(envVars);
                this.#setTokens();
            }
        } else if (!this.appConfig.env) {
            // Env не настроен (нет ни файла, ни 'local') — тихо пробуем дозаполнить токены
            // из process.env, чтобы работал сценарий `docker run -e TELEGRAM_TOKEN=...`.
            // Уже заданные токены при этом не перезаписываются.
            const envVars = this.#getEnvVars(null);
            if (envVars) {
                this.#setTokens(false);
            }
        }
    }

    /**
     * Устанавливает параметры приложения.
     *
     * Частичное обновление: недостающие поля остаются прежними. Интенты
     * копируются, а их слоты-регулярки проверяются на ReDoS (`is_pattern: true` —
     * все слоты, иначе только слоты-RegExp): в `strict_prod` небезопасные слоты
     * отбрасываются, интент без слотов удаляется (см. {@link IAppParam.intents}).
     *
     * @param {Partial<IAppParam>} params - Пользовательские параметры; недостающие поля остаются прежними
     * @returns {void}
     *
     * @example
     * ```ts
     * appContext.setPlatformParams({ welcome_text: 'Привет!', help_text: 'Список команд…' });
     * ```
     */
    public setPlatformParams(params: Partial<IAppParam>): void {
        this.platformParams = { ...this.platformParams, ...params };
        if (this.platformParams.intents) {
            this.platformParams.intents = this.platformParams.intents.map((intent) => ({
                ...intent,
                slots: [...intent.slots],
            }));
        }
        this.platformParams.intents =
            this.platformParams.intents?.filter((intent) => {
                if (intent.is_pattern) {
                    const res = this.command.isDangerRegex(intent.slots);
                    if (res.slots.length) {
                        if (res.slots.length !== intent.slots.length) {
                            intent.slots = res.slots as string[];
                        }
                        return true;
                    }
                    return false;
                }
                // Слоты-RegExp исполняются как регулярки и без is_pattern:
                // проверяем их на ReDoS так же, как слоты pattern-интента.
                const regexSlots = intent.slots.filter((slot) => isRegex(slot));
                if (!regexSlots.length) {
                    return true;
                }
                const res = this.command.isDangerRegex(regexSlots);
                if (res.status || !this.command.strictMode) {
                    // В dev/prod опасное выражение уже залогировано и остаётся как есть.
                    return true;
                }
                const accepted = new Set(res.slots);
                intent.slots = intent.slots.filter((slot) => !isRegex(slot) || accepted.has(slot));
                return intent.slots.length > 0;
            }) || [];
        const upperSlots: string[] = [];
        for (const intent of this.platformParams.intents) {
            if (intent.is_pattern) {
                continue;
            }
            for (const slot of intent.slots) {
                if (typeof slot === 'string' && slot !== slot.toLowerCase()) {
                    upperSlots.push(slot);
                }
            }
        }
        if (upperSlots.length) {
            this.logWarn(
                `Интенты: слоты ${upperSlots.map((s) => `"${s}"`).join(', ')} содержат заглавные буквы и не сработают — реплика пользователя сравнивается в нижнем регистре. Укажите слоты строчными: ${upperSlots.map((s) => `"${s.toLowerCase()}"`).join(', ')}.`,
            );
        }
        // Токены заполняются из окружения только там, где ещё пусто: настройка
        // текстов и интентов не должна подменять явно заданные токены.
        this.#setTokens(false);
    }

    /**
     * Позволяет установить свою реализацию для логирования.
     *
     * `null` не отключает логирование: кастомный логгер снимается, и снова
     * работает встроенный (консоль и файлы в `logs/`).
     * @param {ILogger | null} logger - Логгер или null, чтобы вернуться к встроенному
     * @returns {void}
     *
     * @example
     * ```ts
     * import { Bot } from 'umbot';
     *
     * const appContext = new Bot().getAppContext();
     * appContext.setLogger({ error: (msg, meta) => console.error(msg, meta) });
     * ```
     */
    public setLogger(logger: ILogger | null): void {
        this.#logger = logger;
        // Кэш для горячего пути: usedMetric вызывается несколько раз на каждый
        // запрос, а геттер делает optional-chain проверку логгера. Пересчитываем
        // только при смене логгера.
        this.#usedMetricCache = !!logger?.metric;
    }

    /**
     * Логирование информации
     *
     * **Секреты не маскируются.** В отличие от {@link logError} / {@link logWarn} /
     * {@link logMetric}, этот метод НЕ прогоняет аргументы через конвейер
     * маскирования — они уходят в логгер как есть. Предназначен для
     * операционных сообщений (статус сервера, метрики старта). Никогда не
     * передавайте сюда токены, пароли и другие секреты; для диагностики
     * с метаданными используйте `logWarn`/`logError`.
     *
     * @param {...unknown[]} args - Аргументы для логирования
     *
     * @example
     * ```ts
     * appContext.log('Запрос обработан за', 42, 'мс');
     * appContext.log({ userId: '123', command: 'start' });
     * ```
     */
    public log(...args: unknown[]): void {
        if (this.#logger?.log) {
            try {
                this.#logger.log(...args);
            } catch {
                this.#diagnosticLoggerFailure();
            }
        } else if (this.#isJsonLogs()) {
            // console.log печатает аргументы через пробел; в JSON-режиме склеиваем
            // их той же пробельной схемой, сериализуя не-строки одной строкой.
            console.log(
                this.#jsonLine(
                    'log',
                    args
                        .map((arg) => (typeof arg === 'string' ? arg : safeStringify(arg)))
                        .join(' '),
                ),
            );
        } else {
            console.log(...args);
        }
    }

    /**
     * Логирование ошибки.
     *
     * Текст и метаданные маскируются от секретов (если у логгера не задано
     * `maskSecrets: false`); запись буферизуется для `error.log`, а без своего
     * логгера вне `dev` дополнительно выводится в stderr.
     * Чтобы сохранить цепочку причин, передавайте объект Error в метаданных.
     * Встроенный логгер сериализует `bigint` в метаданных как десятичные строки.
     *
     * @param {string} str - Текст ошибки
     * @param {Record<string, unknown>} [meta] - Дополнительные метаданные
     *
     * @example
     * ```ts
     * appContext.logError('Ошибка подключения к БД', { host: 'localhost', error: err });
     * ```
     */
    public logError(str: string, meta?: Record<string, unknown>): void {
        // Управляющие символы из payload/ошибок платформ не должны делить запись
        // на строки: иначе внешнее значение подделывает error.log и stderr.
        const safeStr = escapeLogText(str);
        if (
            this.#logStoragePausedUntil &&
            !this.#logger?.error &&
            Date.now() < this.#logStoragePausedUntil
        ) {
            // Пауза записи в файл не должна глотать ошибку в dev: без своего логгера
            // она идёт в stderr всегда, как и в prod.
            process.stderr.write(`[umbot] ${this.#maskSecrets(safeStr)}\n`);
            return;
        }
        const [maskedText, maskedMeta] = this.#maskLogData(safeStr, meta);
        if (this.#logger?.error) {
            try {
                this.#logger.error(maskedText, maskedMeta);
            } catch {
                this.#diagnosticLoggerFailure();
            }
        } else if (this.#isJsonLogs()) {
            // Одна и та же строка уходит и в файл, и в stderr: два вызова #jsonLine
            // дали бы разные time и stack — две «разные» записи об одной ошибке.
            const line = this.#jsonLine('error', maskedText, maskedMeta);
            this.#errWarnLog(line, true);
            // Файл logs/error.log в контейнере и serverless никто не читает (а на
            // read-only ФС он и не пишется), поэтому вне dev дублируем запись
            // в stderr — она попадёт в `docker logs` и журнал функции.
            if (this.appMode !== 'dev') {
                process.stderr.write(`${line}\n`);
            }
        } else {
            const data = maskedMeta
                ? { ...maskedMeta, trace: new Error().stack }
                : { trace: new Error().stack };
            const serialized = stringifyLog(data, '\t');
            this.#errWarnLog(`${maskedText}\n${serialized}`, true);
            // Файл logs/error.log в контейнере и serverless никто не читает (а на
            // read-only ФС он и не пишется), поэтому вне dev дублируем короткую строку
            // в stderr — она попадёт в `docker logs` и журнал функции.
            // В dev #errWarnLog и так печатает ошибку в консоль.
            if (this.appMode !== 'dev') {
                process.stderr.write(`[umbot] ${maskedText}\n`);
            }
        }
    }

    /**
     * Возвращает флаг, который говорит о том, нужно ли собирать метрики
     *
     * @returns {boolean} true, если заданный логгер реализует метод metric
     *
     * @example
     * ```ts
     * if (appContext.usedMetric) {
     *   appContext.logMetric('GET_COMMAND', 0.42, { platform: 'alisa' });
     * }
     * ```
     */
    public get usedMetric(): boolean {
        return this.#usedMetricCache;
    }

    /**
     * Логирование метрики
     *
     * Имя метрики и label проходят тот же конвейер маскирования секретов, что и
     * logError/logWarn: в label может попасть, например, полный URL запроса, а
     * для Telegram он содержит токен бота (`https://api.telegram.org/bot<ТОКЕН>/...`),
     * который не должен попасть в системы наблюдаемости.
     *
     * @param name - имя метрики
     * @param value - значение
     * @param label - Дополнительные метаданные
     *
     * @example
     * ```ts
     * appContext.logMetric('GET_COMMAND', 0.42, { platform: 'alisa', command: 'weather' });
     * appContext.logMetric('DB_SELECT', 12.5, { table: 'UsersData' });
     * ```
     */
    public logMetric(name: string, value: unknown, label: Record<string, unknown>): void {
        if (this.#logger?.metric) {
            const [maskedName, maskedLabel] = this.#maskLogData(name, label, false);
            this.#writeMetric(maskedName, value, maskedLabel ?? label);
        }
    }

    /** Принимает только проверенные метаданные: публичный logMetric очищает их до вызова. */
    #writeMetric(name: string, value: unknown, labels: Record<string, unknown>): void {
        try {
            this.#logger?.metric?.(name, value, labels);
        } catch {
            this.#diagnosticLoggerFailure();
        }
    }

    /**
     * Записывает накопленные логи в файлы. Записи идут строго по очереди: две параллельные
     * записи могли бы одновременно ротировать файл и затереть архив `.1` новым файлом.
     * @returns Промис завершения записи
     */
    #saveErrorData(): Promise<void> {
        const write = this.#logWrite.then(() => this.#writeErrorData());
        // Сбой одной записи не должен останавливать следующие.
        this.#logWrite = write.catch(() => undefined);
        return write;
    }

    async #writeErrorData(): Promise<void> {
        if (this.#errWarnData.timeout) {
            clearTimeout(this.#errWarnData.timeout);
        }
        const warnings = this.#errWarnData.warnings.splice(0);
        const errors = this.#errWarnData.errors.splice(0);
        this.#errWarnData.errors = [];
        this.#errWarnData.warnings = [];
        this.#errWarnData.timeout = null;
        if (!warnings.length && !errors.length) {
            return;
        }

        // Защита от недоступного хранилища (read-only ФС в serverless, нет прав,
        // путь занят файлом). Пока пауза активна, накопленные записи отбрасываются
        // без попыток записи: о проблеме уже сообщено в stderr, а повторные попытки
        // ничего не дадут, только раздуют память.
        if (Date.now() < this.#logStoragePausedUntil) {
            return;
        }

        const results = await Promise.all([
            warnings.length
                ? this.#saveLog('warn.log', warnings.join('\n'), false).catch(() => false)
                : Promise.resolve(true),
            errors.length
                ? this.#saveLog('error.log', errors.join('\n'), false).catch(() => false)
                : Promise.resolve(true),
        ]);
        if (results.every(Boolean)) {
            // Хранилище доступно (в том числе снова доступно после паузы) —
            // снимаем счётчик сбоев.
            this.#logStorageFailCount = 0;
            this.#logStoragePausedUntil = 0;
            return;
        }
        this.#logStorageFailCount++;
        if (this.#logStorageFailCount >= LOG_STORAGE_MAX_FAILURES) {
            this.#logStorageFailCount = 0;
            this.#logStoragePausedUntil = Date.now() + LOG_STORAGE_PAUSE_MS;
            this.#reportLogStorageFailure();
        }
    }

    /**
     * Сообщает о недоступности хранилища логов в обход самого конвейера логирования.
     * Писать об этом через logError нельзя — конвейер неисправен, получим
     * зацикливание «ошибки записи ошибки». Поэтому напрямую в stderr.
     */
    #reportLogStorageFailure(): void {
        process.stderr.write(
            `[umbot] Не удалось записать логи в "${this.appConfig.error_log}". ` +
                `Запись приостановлена на ${Math.round(LOG_STORAGE_PAUSE_MS / 1000)} с, ` +
                `новые записи за это время будут отброшены.\n`,
        );
    }

    #errWarnLog(msg: string, isError: boolean): void {
        // В JSON-режиме запись уже содержит time; текстовый формат ставит время
        // префиксом — оба вида остаются построчно парсимыми.
        if (isError) {
            this.#errWarnData.errors.push(
                this.#isJsonLogs() ? msg : `[${new Date().toISOString()}]: ${msg}`,
            );
        } else {
            this.#errWarnData.warnings.push(
                this.#isJsonLogs() ? msg : `[${new Date().toISOString()}]: ${msg}`,
            );
        }
        if (!this.#errWarnData.timeout) {
            // Таймер удерживает процесс до записи буфера, даже если polling остановлен.
            this.#errWarnData.timeout = setTimeout(() => {
                this.#errWarnData.timeout = null;
                this.#saveErrorData().catch(() => {
                    // Сбои записи обрабатываются внутри #writeErrorData;
                    // логировать их здесь нельзя — новый цикл ошибок.
                });
            }, 200);
        }
    }

    /**
     * Логирование предупреждения. Встроенный логгер сериализует `bigint` в метаданных
     * как десятичные строки.
     * @param {string} str - Текст предупреждения
     * @param {Record<string, unknown>} [meta] - Дополнительные метаданные
     * @param {object} [options] - Параметры вывода
     * @param {boolean} [options.stderr=false] - Вне режима `dev` и без своего логгера дублировать
     *   текст в stderr, как это делает {@link logError}. Для предупреждений, которые нельзя
     *   пропустить (безопасность конфигурации): файл `warn.log` в контейнере никто не читает.
     *
     * @example
     * ```ts
     * appContext.logWarn('Текст обрезан до 1024 символов', { original: longText, truncated: shortText });
     * appContext.logWarn('Вебхук принимает запросы без проверки подписи', undefined, { stderr: true });
     * ```
     */
    public logWarn(
        str: string,
        meta?: Record<string, unknown>,
        options?: { stderr?: boolean },
    ): void {
        // Как в logError: внешние значения не должны добавлять строки в журнал.
        const safeStr = escapeLogText(str);
        const filePaused =
            this.#logStoragePausedUntil !== 0 &&
            !this.#logger?.warn &&
            Date.now() < this.#logStoragePausedUntil;
        if (filePaused && this.appMode !== 'dev') {
            if (options?.stderr) {
                process.stderr.write(`[umbot] ${this.#maskSecrets(safeStr)}\n`);
            }
            return;
        }
        const [maskedText, maskedMeta] = this.#maskLogData(safeStr, meta);
        if (this.#logger?.warn) {
            try {
                this.#logger.warn(maskedText, maskedMeta);
            } catch {
                this.#diagnosticLoggerFailure();
            }
        } else if (this.#isJsonLogs()) {
            const line = this.#jsonLine('warn', maskedText, maskedMeta);
            if (this.appMode === 'dev') {
                console.warn(line);
            } else if (options?.stderr) {
                process.stderr.write(`${line}\n`);
            }
            if (!filePaused) {
                this.#errWarnLog(line, false);
            }
        } else {
            this.#logWarnText(maskedText, maskedMeta, options?.stderr === true, filePaused);
        }
    }

    /**
     * Человекочитаемая ветка {@link logWarn}: консоль в dev, stderr по запросу
     * и буфер файлового warn.log с многострочным представлением метаданных.
     */
    #logWarnText(
        maskedText: string,
        maskedMeta: Record<string, unknown> | undefined,
        toStderr: boolean,
        filePaused: boolean,
    ): void {
        if (this.appMode === 'dev') {
            if (maskedMeta) {
                console.warn(maskedText, maskedMeta);
            } else {
                console.warn(maskedText);
            }
        } else if (toStderr) {
            process.stderr.write(`[umbot] ${maskedText}\n`);
        }
        if (!filePaused) {
            this.#errWarnLog(
                maskedMeta ? `${maskedText}\n${stringifyLog(maskedMeta, '\t')}` : maskedText,
                false,
            );
        }
    }

    /**
     * Сохраняет данные в JSON файл
     * @param fileName - Имя файла
     * @param data - Данные для сохранения
     * @returns Promise<boolean> — true в случае успешного сохранения
     *
     * @example
     * ```ts
     * const saved = await appContext.saveFileData('config.json', { key: 'value' });
     * if (saved) console.log('Данные сохранены');
     * ```
     */
    public async saveFileData(fileName: string, data: unknown): Promise<boolean> {
        return saveJsonFile(this.appConfig, fileName, JSON.stringify(data), this.#logErrorBind);
    }

    /**
     * Включён ли JSON-формат встроенного логгера (`logFormat: 'json'`).
     */
    #isJsonLogs(): boolean {
        return this.appConfig.logFormat === 'json';
    }

    /**
     * Собирает запись JSON-лога одной строкой: `{time, level, msg, meta?, stack?}`.
     * `meta` включается только когда есть, `stack` — только у error (в warn/log
     * стек трейсинга нет: он раздувал бы агрегаторы без пользы).
     * @param level Уровень записи: 'log', 'warn' или 'error'
     * @param msg Маскированный текст записи
     * @param meta Маскированные метаданные (опционально)
     * @returns Одна строка JSON — агрегаторы парсят её построчно
     */
    #jsonLine(
        level: 'log' | 'warn' | 'error',
        msg: string,
        meta?: Record<string, unknown>,
    ): string {
        return stringifyLog({
            time: new Date().toISOString(),
            level,
            msg,
            ...(meta !== undefined ? { meta } : {}),
            ...(level === 'error' ? { stack: new Error().stack } : {}),
        });
    }

    /** Маскирует известные секреты конфигурации также при нестандартном формате токена. */
    #maskDiagnosticText(text: string): string {
        let result = this.#maskSecrets(text, true);
        const salt = this.appConfig.diagnostics?.hashSalt;
        if (salt) {
            result = result.replaceAll(salt, '***');
        }
        for (const platform in this.appConfig.tokens) {
            const values = this.appConfig.tokens[platform];
            for (const key in values) {
                const value = values[key];
                if (
                    typeof value === 'string' &&
                    value.length > 0 &&
                    value.length <= result.length &&
                    SECRET_KEY_PATTERN.test(key)
                ) {
                    result = result.replaceAll(value, '***');
                }
            }
        }
        return result;
    }

    /** Ошибка пользовательского логгера не должна повторно попасть в тот же логгер. */
    #diagnosticLoggerFailure(): void {
        const now = Date.now();
        if (now - this.#diagnosticLoggerWarnAt < 60_000) {
            return;
        }
        this.#diagnosticLoggerWarnAt = now;
        try {
            process.stderr.write('[umbot] diagnostic logger failed\n');
        } catch {
            /* Канал stderr может быть закрыт приложением. */
        }
    }

    /**
     * Скрывает секретные данные в тексте.
     * @param text Текст для маскировки секретов
     * @param force Маскировать независимо от настройки пользовательского логгера
     */
    #maskSecrets(text: string, force = false): string {
        if (!text || (!force && this.#logger?.maskSecrets === false)) {
            return text;
        }

        let result = text;
        for (const { regex, minLength, replacement } of PATTERNS) {
            // Граница задана рядом с шаблоном; короткие labels не запускают лишние RegExp.
            if (result.length >= minLength) {
                result = result.replace(regex, replacement);
            }
        }

        return result;
    }

    /**
     * Маскирует текст и метаданные перед передачей в любой логгер.
     *
     * Копия метаданных создаётся рекурсивно, чтобы пользовательский объект не
     * изменялся. Набор текущего пути нужен именно для циклов: повторная ссылка
     * в другой ветке должна быть обработана повторно, а не ошибочно считаться циклом.
     */
    #maskLogData(
        text: string,
        meta?: Record<string, unknown>,
        diagnosticContext = true,
    ): [string, Record<string, unknown> | undefined] {
        if (diagnosticContext && this.diagnostics?.config.errorMessages === 'kind-only') {
            const host = this.diagnostics.current;
            return [
                'Диагностика: текст записи отключён (kind-only)',
                host ? this.diagnostics.snapshot(host).toLogMeta() : undefined,
            ];
        }
        if (this.#logger?.maskSecrets === false) {
            return [text, meta];
        }

        let maskedMeta: Record<string, unknown> | undefined;
        if (meta) {
            try {
                maskedMeta = this.#maskUnknown(meta, new Set()) as Record<string, unknown>;
            } catch {
                // Кидающий геттер или revoked Proxy в meta не должны ломать логирование:
                // logError вызывается в catch-блоках, и исключение там потеряет исходную ошибку.
                maskedMeta = { meta: '[meta unserializable]' };
            }
        }
        const host = diagnosticContext ? this.diagnostics?.current : undefined;
        if (diagnosticContext && host && !maskedMeta?.diagnostics) {
            maskedMeta = { ...maskedMeta, ...this.diagnostics!.snapshot(host).toLogMeta() };
        }
        return [this.#maskSecrets(text), maskedMeta];
    }

    /**
     * Рекурсивно создаёт безопасную для логирования копию неизвестного значения.
     * В деталях ошибки очищает URL и приводит bigint к строке для JSON.
     */
    #maskUnknown(value: unknown, parents: Set<object>, errorBudget?: IErrorLogBudget): unknown {
        if (errorBudget) {
            errorBudget.remaining--;
            if (typeof value === 'bigint') {
                return value.toString();
            }
            if (typeof value === 'function') {
                return '[unserializable]';
            }
        }
        if (typeof value === 'string') {
            return this.#maskSecrets(errorBudget ? redactUrlsInText(value) : value);
        }
        if (value === null || typeof value !== 'object') {
            return value;
        }
        if (value instanceof Date) {
            return errorBudget ? Date.prototype.toISOString.call(value) : value.toISOString();
        }
        if (parents.has(value)) {
            return '[Circular]';
        }

        parents.add(value);
        try {
            if (value instanceof Error) {
                return this.#maskError(
                    value,
                    parents,
                    errorBudget ?? { remaining: LOG_ERROR_VALUE_LIMIT },
                );
            }
            if (Array.isArray(value)) {
                return errorBudget
                    ? this.#maskErrorList(value, parents, errorBudget)
                    : value.map((item) => this.#maskUnknown(item, parents));
            }
            if (errorBudget) {
                return this.#maskErrorRecord(value, parents, errorBudget);
            }

            const result: Record<string, unknown> = {};
            for (const [key, item] of Object.entries(value)) {
                // Поле с «говорящим» именем маскируем целиком вместе с вложенными
                // объектами и массивами: формат токена у платформы может измениться,
                // а имя поля в метаданных останется тем же.
                if (SECRET_KEY_PATTERN.test(key)) {
                    result[key] = '***';
                    continue;
                }
                result[key] = this.#maskUnknown(item, parents);
            }
            return result;
        } finally {
            parents.delete(value);
        }
    }

    /**
     * Ограничивает число прочитанных элементов общим лимитом для ошибки.
     */
    #maskErrorList(
        values: readonly unknown[],
        parents: Set<object>,
        budget: IErrorLogBudget,
    ): unknown[] {
        const result: unknown[] = [];
        for (let index = 0; index < values.length; index++) {
            if (budget.remaining === 0) {
                result.push('[truncated]');
                break;
            }
            result.push(this.#maskUnknown(values[index], parents, budget));
        }
        return result;
    }

    /**
     * Читает значения полей причины по одному, чтобы соблюдать общий лимит.
     */
    #maskErrorRecord(
        value: object,
        parents: Set<object>,
        budget: IErrorLogBudget,
    ): Record<string, unknown> {
        const result = Object.create(null) as Record<string, unknown>;
        for (const key of Object.keys(value)) {
            if (budget.remaining === 0) {
                result[key] = '[truncated]';
                break;
            }
            if (SECRET_KEY_PATTERN.test(key)) {
                budget.remaining--;
                result[key] = '***';
                continue;
            }
            const item: unknown = Reflect.get(value, key);
            result[key] = this.#maskUnknown(item, parents, budget);
        }
        return result;
    }

    /**
     * Создаёт безопасную для логирования копию Error: базовые поля, диагностические
     * code/errno/syscall, errors у AggregateError и цепочку cause.
     */
    #maskError(
        error: Error,
        parents: Set<object>,
        budget: IErrorLogBudget,
    ): Record<string, unknown> {
        const result: Record<string, unknown> = {};
        for (const key of ERROR_LOG_FIELDS) {
            try {
                if (budget.remaining === 0) {
                    result[key] = '[truncated]';
                    break;
                }
                const value: unknown = Reflect.get(error, key);
                if (
                    value === undefined ||
                    (key === 'stack' && value === '') ||
                    (key === 'errors' && !Array.isArray(value))
                ) {
                    continue;
                }
                result[key] = this.#maskUnknown(value, parents, budget);
            } catch {
                // Геттер поля может бросить исключение, даже когда остальная ошибка доступна.
                result[key] = '[unserializable]';
            }
        }
        return result;
    }

    /**
     * Сохраняет лог ошибки
     * @param {string} fileName - Имя файла лога
     * @param {string} errorText - Текст ошибки
     * @param {boolean} usedDate - Флаг, говорящий о том, нужно ли добавлять время или нет.
     * @returns {Promise<boolean>} true в случае успешного сохранения
     */
    async #saveLog(
        fileName: string,
        errorText: string | null = '',
        usedDate: boolean = true,
    ): Promise<boolean> {
        const msg = `${usedDate ? `[${new Date().toISOString()}]: ` : ''}${errorText}\n`;
        const dir: IDir = {
            path: this.appConfig.error_log || join(__dirname, '..', '..', 'json'),
            fileName,
        };
        if (this.appMode === 'dev') {
            console.error(msg);
        }
        await this.#rotateLogIfNeeded(join(dir.path, fileName));
        // errorLogger не передаётся: сбой записи лога через logError породил бы
        // новую запись — цикл ошибок. Обработкой сбоев занимается #writeErrorData.
        return saveData(dir, this.#maskSecrets(msg), 'a');
    }

    /**
     * Переименовывает файл лога в `<имя>.1` (предыдущая копия заменяется), когда он
     * достиг `LOG_FILE_MAX_SIZE`. Логи пишет и анонимный трафик (мусорные запросы
     * на вебхук), поэтому без предела файл растёт, пока не займёт весь диск.
     *
     * @param filePath Полный путь к файлу лога
     */
    async #rotateLogIfNeeded(filePath: string): Promise<void> {
        try {
            const info = await stat(filePath);
            if (info.size >= LOG_FILE_MAX_SIZE) {
                await rename(filePath, `${filePath}.1`);
            }
        } catch {
            // Файла ещё нет или ротация не удалась — запись продолжится в текущий файл.
        }
    }
}

/** @internal */
export const defaultSaveFileData = AppContext.prototype.saveFileData;
