/**
 * Ядро конфигурации и типов для umbot.
 *
 * Этот файл определяет:
 * - Режимы работы приложения (dev / prod / strict_prod)
 * - Структуру конфигурации (пути, БД, токены)
 * - Формат команд (интентов)
 * - Систему плагинов (i18n, NLU, RegExp)
 *
 * Все типы предназначены для строгой типизации и автодополнения в IDE.
 */
import type { IDiagnosticsConfig } from '../utils/diagnostics/types';
import { INlu } from '../../components';
import type { IMemorySessionConfig } from '../utils/MemorySessionStorage';
import type { ITurnConcurrency } from './IBot';
import type { BotController } from '../../controller';
import type { IDbTableSchema } from '../../models/db/schema';

/**
 * Режим работы приложения.
 * - `dev` — разработка: логи в консоль; ReDoS-проверка выполняется, но
 *   небезопасные выражения не отклоняются. При включённой диагностике
 *   трейс запросов включён по умолчанию.
 * - `prod` — продакшн: ошибки пишутся в файл и stderr; ReDoS-проверка та же,
 *   что в `dev` (предупреждение при установленном `re2`, ошибка без него).
 * - `strict_prod` — логирование как в `prod`; небезопасные регулярные выражения
 *   отбрасываются при регистрации команд и проверке интентов (`CommandReg.strictMode`).
 *   Других проверок спецификации платформ режим не включает.
 */
export type TAppMode = 'dev' | 'prod' | 'strict_prod';
/**
 * Тип для HTTP-клиента, используемого в приложении.
 *
 * Должен соответствовать fetch-совместимому API.
 * Может быть заменён на кастомную реализацию (например, с таймаутами, retry).
 *
 * @example
 * ```ts
 * import type { THttpClient } from 'umbot';
 *
 * const customFetch: THttpClient = async (url, init) => {
 *   // Свой предел транспорта; входящий signal несёт бюджет Request и отмену.
 *   const timeout = AbortSignal.timeout(5000);
 *   const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
 *   return fetch(url, { ...init, signal });
 * };
 * ```
 */
export type THttpClient = (url: URL | string | Request, init?: RequestInit) => Promise<Response>;

/**
 * @interface IDir
 * Интерфейс для работы с директориями
 *
 * Используется для указания пути к файлу и его имени
 * при сохранении данных.
 *
 * @example
 * ```ts
 * const dir: IDir = {
 *   path: './data',
 *   fileName: 'config.json'
 * };
 * ```
 */
export interface IDir {
    /**
     * Путь к директории
     *
     * Может быть абсолютным или относительным путем
     * к директории, где будет сохранен файл.
     */
    path: string;
    /**
     * Имя файла
     *
     * Имя файла, который будет создан в указанной директории.
     */
    fileName: string;
}

/**
 * Поддерживаемые платформы приложения.
 *
 * Допустимые значения:
 * - `T_ALISA` — Яндекс.Алиса
 * - `T_VK` — ВКонтакте
 * - `T_TELEGRAM` — Telegram
 * - `T_VIBER` — Viber
 * - `T_MARUSIA` — Маруся (Mail.ru)
 * - `T_SMART_APP` — Сбер SmartApp
 * - `T_MAX_APP` — MAX
 * - `string` — любое произвольное имя платформы, для которой реализован адаптер
 *
 * @remarks
 * Использование неизвестного значения может привести к отсутствию адаптера и ошибкам выполнения.
 */
export type TAppType = string;

/**
 * Имена метрик, которые фреймворк передаёт в `logger.metric(name, value, labels)`.
 *
 * Значение зависит от метрики: длительность в миллисекундах, счётчик событий
 * или метка времени `Date.now()` (START_WEBHOOK). Семантика указана
 * в комментарии каждого значения.
 *
 * @example
 * ```ts
 * import { Bot, EMetric } from 'umbot';
 *
 * declare const histogram: { observe(value: number): void };
 * const bot = new Bot();
 * bot.setLogger({
 *     metric: (name, value) => {
 *         if (name === EMetric.END_WEBHOOK) histogram.observe(Number(value));
 *     },
 * });
 * ```
 */
export enum EMetric {
    /** Полное время диагностируемого запроса, мс. */
    REQUEST_TOTAL = 'umbot_diagnostic_request_end',
    /** Счётчик медленных запросов. */
    REQUEST_SLOW = 'umbot_diagnostic_request_slow',
    /** Счётчик пустых ответов. */
    RESPONSE_EMPTY = 'umbot_diagnostic_response_empty',
    /** Счётчик отказов исходящих операций. */
    OUTBOUND_FAILED = 'umbot_diagnostic_outbound_failed',
    /** Счётчик диагностических ошибок. */
    ERROR_TOTAL = 'umbot_diagnostic_error_total',
    /** Счётчик отброшенных строк диагностики. */
    EVENTS_DROPPED = 'umbot_diagnostic_events_dropped',
    /** Счётчик отброшенных вызовов хуков. */
    HOOK_DROPPED = 'umbot_diagnostic_hook_dropped',
    /** Исходящий HTTP-запрос к API платформы (внутри `Request`). */
    REQUEST = 'umbot_http_request_duration_ms',
    /** Поиск интента из `platformParams.intents`. */
    GET_INTENT = 'umbot_get-intent_duration_ms',
    /** Поиск команды среди зарегистрированных через `addCommand`. */
    GET_COMMAND = 'umbot_get-command_duration_ms',
    /** Выполнение `action()` контроллера (обработчики команд и шагов сюда не входят). */
    ACTION = 'umbot_action_duration_ms',
    /** Выполнение цепочки middleware. */
    MIDDLEWARE = 'umbot_middleware_duration_ms',
    /** Начало обработки вебхука; значение — метка времени `Date.now()`, а не длительность. */
    START_WEBHOOK = 'umbot_request_start',
    /** Полное время обработки входящего вебхука. */
    END_WEBHOOK = 'umbot_request_duration_ms',
    /** Запрос UPDATE к базе данных. */
    DB_UPDATE = 'umbot_db_update_ms',
    /** Запрос INSERT к базе данных. */
    DB_INSERT = 'umbot_db_insert_ms',
    /** Запрос DELETE к базе данных. */
    DB_REMOVE = 'umbot_db_remove_ms',
    /** Запрос SELECT к базе данных. */
    DB_SELECT = 'umbot_db_select_ms',
    /** Сколько миллисекунд запрос ждал освобождения очереди разговора (режим `turnConcurrency`). */
    QUEUE_WAIT = 'umbot_turn_queue_wait_ms',
    /** Запрос разговора не обработан ('drop', переполнение 'serial', отмена 'latest'); значение — счётчик. */
    QUEUE_DROPPED = 'umbot_turn_queue_dropped',
    /** Вебхук подтверждён до завершения обработки (`ackEarly`); значение — счётчик. */
    WEBHOOK_ACK_EARLY = 'umbot_webhook_ack_early',
    /** Раннее подтверждение не отправлено (дедлайн прошёл или нет разрешения `ackEarly`); значение — счётчик. */
    WEBHOOK_ACK_BLOCKED = 'umbot_webhook_ack_blocked',
    /** Событие batch-конверта не обработано (временная ошибка); значение — счётчик. */
    TURN_BATCH_FAILED = 'umbot_turn_batch_failed',
}

/**
 * @interface IAppDB
 * Параметры подключения к базе данных
 *
 * Определяет параметры для подключения к базе данных,
 * включая хост, учетные данные и дополнительные опции.
 *
 * @example
 * ```ts
 * const dbConfig: IAppDB = {
 *   host: 'localhost',
 *   user: 'admin',
 *   pass: 'password',
 *   database: 'bot_db',
 *   options: {
 *     port: 3306,
 *     charset: 'utf8mb4'
 *   }
 * };
 * ```
 */
export interface IAppDB {
    /**
     * Адрес сервера базы данных
     *
     * Может быть указан как localhost или IP-адрес сервера.
     */
    host: string;
    /**
     * Имя пользователя для подключения
     */
    user?: string;
    /**
     * Пароль для подключения
     */
    pass?: string;
    /**
     * Название базы данных
     */
    database: string;
    /**
     * Дополнительные параметры подключения
     *
     * Могут включать специфичные для БД параметры,
     * такие как порт, кодировка и т.д.
     */
    options?: Record<string, unknown>;
}

/**
 * @interface IAppIntent
 * Конфигурация интента (команды)
 *
 * Определяет структуру команды, включая ее имя,
 * триггеры активации и флаг использования регулярных выражений.
 *
 * @example
 * ```ts
 * // Простая команда
 * const intent: IAppIntent = {
 *   name: 'greeting',
 *   slots: ['привет', 'здравствуй'],
 *   is_pattern: false
 * };
 *
 * // Команда с регулярным выражением
 * const patternIntent: IAppIntent = {
 *   name: 'numbers',
 *   slots: ['\\b\\d{3}\\b'],
 *   is_pattern: true
 * };
 * ```
 */
export interface IAppIntent {
    /**
     * Уникальный идентификатор команды
     */
    name: string;
    /**
     * Триггеры активации команды.
     *
     * Может содержать строки (поиск подстроки) и/или регулярные выражения.
     * При `is_pattern: true` строки интерпретируются как регулярные выражения.
     *
     * @example
     * ```ts
     * // Простые слова
     * slots: ['привет', 'здравствуй']
     *
     * // Регулярное выражение для чисел
     * slots: ['\\b\\d{3}\\b']
     *
     * // Строки + RegExp в одном слоте
     * slots: ['привет', /\b\+7\s?\d{3}\b/]
     * ```
     */
    slots: (string | RegExp)[];
    /**
     * Флаг использования регулярных выражений
     *
     * Если true, строки в slots интерпретируются как регулярные выражения.
     *
     * @defaultValue false
     */
    is_pattern?: boolean;
}

/**
 * Интерфейс для сохранения токенов
 */
export interface ITokenPlatform {
    /**
     * Токены и дополнительная информация (например, секреты), которые необходимы для корректной работы указанной платформы.
     */
    [platformName: string]: {
        token?: string;
        [name: string]: string | number | undefined;
    };
}

/**
 * Основная конфигурация приложения
 *
 * Определяет основные настройки приложения, включая пути к директориям,
 * конфигурацию базы данных, токены платформ и флаги режимов работы.
 *
 * @example
 * ```ts
 * const config: IAppConfig = {
 *   error_log: './logs',
 *   json: './data',
 *   db: {
 *     host: 'localhost',
 *     database: 'bot_db'
 *   },
 *   isLocalStorage: true,
 *   env: '.env'
 * };
 * ```
 *
 * @group Основное
 */
export interface IAppConfig {
    /**
     * Поведение при исключении в цепочке middleware.
     *
     * `'skip'` (по умолчанию) — обработчик не запускается, ошибка пишется в лог и
     * диагностику, платформа получает HTTP 200, чтобы не включались повторные доставки.
     * `'fail'` — исключение пробрасывается наружу: `run()` отклоняет промис,
     * вебхук отвечает 5xx, и платформа повторяет доставку.
     * @defaultValue 'skip'
     * @example `bot.setAppConfig({ middlewareErrorMode: 'fail' });`
     */
    middlewareErrorMode?: 'skip' | 'fail';
    /** Диагностика включается явно. @example `bot.setAppConfig({ diagnostics: { enabled: true } });` */
    diagnostics?: IDiagnosticsConfig;
    /**
     * Предел ожидания асинхронного NLU-провайдера (`plugins.nlu`, вернувшего Promise), мс.
     *
     * `0` — без предела. При истечении провайдер отменяется через `signal`, платформенный
     * NLU сохраняется, ошибка пишется в лог, запрос продолжает обработку. Синхронные
     * провайдеры опцию не используют. Положительная дробь округляется вниз до целого ≥ 1,
     * значение больше предела таймера Node (2^31−1 мс) ограничивается этим пределом.
     * @defaultValue 5000
     * @example `bot.setAppConfig({ nluTimeoutMs: 1500 }); // 0 — без таймаута`
     */
    nluTimeoutMs?: number;
    /**
     * Путь к директории для логов ошибок и предупреждений.
     *
     * По умолчанию `<cwd>/logs`; каталог создаётся при первой записи.
     * @defaultValue `<cwd>/logs`
     */
    error_log?: string;
    /**
     * Путь к директории для JSON-файлов (база `FileAdapter`, `saveFileData`).
     *
     * По умолчанию `<cwd>/json`; каталог создаётся при первой записи.
     * @defaultValue `<cwd>/json`
     */
    json?: string;
    /**
     * Конфигурация базы данных
     */
    db?: IAppDB;
    /**
     * Таблицы приложения (свои модели на `Model`). После подключения к БД ядро передаёт
     * их в `ensureSchema()` DB-адаптера вместе со встроенными (`DB_TABLES_SCHEMA`):
     * адаптер создаёт недостающие таблицы и индексы, как для встроенных.
     *
     * @example
     * ```ts
     * bot.setAppConfig({
     *     dbTables: [
     *         {
     *             tableName: 'Rooms',
     *             primaryKeyName: 'roomId',
     *             uniqueKeys: [],
     *             fields: { roomId: { type: 'string', maxLength: 32 }, data: { type: 'text' } },
     *             indexes: [['roomId']],
     *         },
     *     ],
     * });
     * ```
     */
    dbTables?: readonly IDbTableSchema[];
    /**
     * Флаг использования локального хранилища платформы.
     * Перед включением флага убедитесь, что платформа поддерживает хранение данных в локальном хранилище.
     * Также некоторые платформы требуют, чтобы была установлена соответствующая настройка у приложения.
     *
     * При указании опции в значение `true` фреймворк автоматически сохранит все данные из userData в платформу,
     * также все данные от платформы записываются в userData.
     * Рекомендуется использовать в том случае, если вам не нужна база данных.
     *
     * Если платформа не поддерживает локальное хранилище (Telegram, VK, MAX, Viber), данные хранятся в БД,
     * а без DB-адаптера — в памяти процесса (см. `memorySession`). Сессия в памяти теряется при перезапуске
     * и не разделяется между процессами и инстансами (кластер, serverless) — для надёжного хранения подключите БД.
     */
    isLocalStorage?: boolean;
    /**
     * Сессия `userData` в памяти процесса — аналог `MemorySessionStorage` у grammY.
     *
     * Используется только при `isLocalStorage: true`, если платформа не поддерживает локальное хранилище
     * и DB-адаптер не подключён. По умолчанию: до 10 000 ключей разговора на платформу
     * (в группе у одного пользователя разные чаты — отдельные записи), данные живут
     * 24 часа с последнего обновления записи. `false` — отключить сессию в памяти
     * (при подключённой БД `userData` продолжает сохраняться туда).
     *
     * Данные теряются при перезапуске процесса и не разделяются между процессами (кластер, несколько реплик,
     * serverless) — в таких случаях подключите DB-адаптер.
     *
     * @example
     * ```ts
     * bot.setAppConfig({ isLocalStorage: true, memorySession: { maxSize: 50_000, ttl: 60 * 60 * 1000 } });
     * ```
     */
    memorySession?: IMemorySessionConfig | false;
    /**
     * Конкурентность обработки запросов одного разговора: что делать, когда предыдущий
     * запрос того же ключа разговорной сессии ещё выполняется. Ключ разговорной сессии —
     * пользователь и чат (`controller.userId` + `controller.chatId`), поэтому запросы
     * одного человека в разных чатах и запросы разных пользователей одного чата не
     * блокируют друг друга.
     *
     * Режимы: `'wait'` (по умолчанию) — ждать до `maxWait`, затем выполнять параллельно;
     * `'serial'` — строгая очередь с потолком `maxQueue`; `'drop'` — не обрабатывать,
     * пока предыдущий выполняется; `'latest'` — выполнять только самый свежий запрос.
     * У платформ с `getResponseTimeout()` (голосовые) режим принудительно `'wait'`
     * (настройка `mode` не применяется), а ожидание ограничено половиной оставшегося
     * срока ответа.
     *
     * Неверные значения (`mode` с опечаткой, непригодные `maxWait`/`maxQueue`,
     * конфигурация — не объект: строка, число или массив) заменяются стандартными:
     * при первом занятом разговоре пишется одно предупреждение с полем и значением.
     *
     * По умолчанию очередь живёт в памяти процесса: при нескольких репликах нужна
     * маршрутизация разговора на одну реплику либо внешняя очередь через
     * `bot.setCoordination()`.
     *
     * @example
     * ```ts
     * bot.setAppConfig({ turnConcurrency: { mode: 'serial', maxQueue: 64 } });
     * ```
     */
    turnConcurrency?: ITurnConcurrency;
    /**
     * Свой ключ разговорной сессии вместо стандартной пары «пользователь + чат».
     *
     * Стандартный ключ: `userId` в личных диалогах и голосовых платформах,
     * `userId_chatId[_threadId]` в группах и тредах — когда идентификатор чата
     * отличается от пользователя. Если строковый id содержит «_» (в том числе
     * у встроенной платформы), ключ собирается в JSON-массив: склейка через
     * разделитель дала бы один ключ разным парам. Hook нужен для нестандартных
     * областей: например, состояние на рабочее пространство или на всю платформу.
     *
     * Hook вызывается после разбора запроса адаптером (до очереди и загрузки
     * состояния): возвращённая строка становится ключом в БД, memory-сессии
     * и очереди конкурентности. Возвращайте пустую строку, чтобы запрос
     * выполнялся без очереди, без записи в БД и без сессии в памяти. Состояние,
     * которое несёт сама платформа (Алиса, Маруся: поле state запроса при
     * включённом isLocalStorage), пустой ключ не отключает.
     *
     * Ключ меняет **и область состояния, и единицу сериализации очереди**. Не
     * используйте его как бизнес-ключ (например, номер заявки): тогда `userData`
     * разных пользователей станет общим. Атомарность бизнес-операции обеспечивает
     * транзакция/compare-and-set приложения, а очередь защищает только состояние
     * разговора. Рецепт — в `recipes.md`, «Заявка с TTL и конкурентным подтверждением».
     *
     * @param controller Контроллер текущего запроса
     * @returns Ключ разговорной сессии
     *
     * @example
     * ```ts
     * // Состояние общее для всего чата, а не для пары (пользователь, чат)
     * bot.setAppConfig({
     *     conversationKey: (controller) => String(controller.chatId ?? controller.userId),
     * });
     * ```
     */
    conversationKey?: (controller: BotController) => string;
    /**
     * Предельный срок HTTP-подтверждения вебхука, мс. Ограничивает дедлайн
     * раннего подтверждения (`platformOptions.ackEarly` с `when: 'deadline'`):
     * ядро подтверждает приём не позже этого срока (с запасом до дедлайна) и
     * продолжает обработку в фоне. Для платформ со своим протокольным дедлайном
     * адаптер объявляет его через `getAckDeadline()` — из двух сроков берётся
     * минимальный. Если ни конфиг, ни адаптер не задают срока, deadline-подтверждение
     * невозможно: HTTP-ответ отправляется после завершения обработки.
     *
     * Подтверждение до завершения обработки не гарантирует доставку: падение
     * процесса между подтверждением и завершением теряет запрос. Долговечный
     * режим — отдельная queue/outbox интеграция. Положительная дробь округляется
     * вниз до целого ≥ 1, значение больше предела таймера Node (2^31−1 мс)
     * ограничивается этим пределом.
     * `setAppConfig()` предупреждает о непригодном значении один раз на экземпляр
     * бота. `0` и отсутствие значения отключают собственный срок без предупреждения.
     *
     * @example
     * ```ts
     * // Подтверждать приём вебхука не позже 2 с (ответ чат-платформам уходит через API)
     * bot.setAppConfig({ webhookAckTimeout: 2000 });
     * ```
     */
    webhookAckTimeout?: number;
    /**
     * Предельное время graceful shutdown по SIGTERM/SIGINT, мс.
     *
     * Страховка взводится до остановки сервера, очередей и плагинов: если
     * пользовательский handler, `destroy()` плагина или запись лога зависли,
     * таймер завершит процесс, если цикл событий продолжает работать. После
     * очистки на оставшиеся дескрипторы отводится до 5 секунд из того же срока.
     *
     * Программный `bot.close()` этим пределом не ограничивается: обрывать
     * очистку зависимостей под работающими handler'ами нельзя. Значение
     * должно быть целым числом от 1 до 2 147 483 647 мс. Для остальных значений
     * применяется предел по умолчанию.
     *
     * @defaultValue 10000
     *
     * @example
     * ```ts
     * // Оставляем запас до принудительной остановки оркестратором на 30-й секунде.
     * bot.setAppConfig({ shutdownTimeoutMs: 25_000 });
     * ```
     */
    shutdownTimeoutMs?: number;
    /**
     * Сколько доставок вебхуков помнит встроенная дедупликация (in-memory).
     *
     * Дедупликация хранит ID (или хэш тела) недавних доставок, чтобы повтор
     * запроса от платформы не запустил логику второй раз. Записи живут час,
     * но кольцевой буфер ограничен по числу: при нагрузке выше `size / 60 с`
     * старейшая запись вытесняется раньше часа. Лимит по умолчанию — 10 000
     * записей: окно не меньше минуты при нагрузке примерно до 165 запросов/с
     * (запись занимает единицы сотен байт). Допустимо целое число от 100 до
     * 1 000 000; значение вне диапазона не ломает дедупликацию — действует
     * предел по умолчанию, о нём пишется предупреждение. Если предел
     * срабатывает, в `warn.log` появляется одно предупреждение о сокращении окна.
     *
     * Несколько реплик делят доставки только через общий провайдер
     * (`bot.setCoordination`); встроенный лимит к внешнему хранилищу не применяется —
     * объём ограничивает сам провайдер.
     *
     * @defaultValue 10000
     *
     * @example
     * ```ts
     * // Окно не меньше минуты при 1000 запросах/с
     * bot.setAppConfig({ deliveryDedupSize: 60_000 });
     * ```
     */
    deliveryDedupSize?: number;
    /**
     * Бюджет памяти на ответы, которые дедупликация воспроизводит повторам, байт.
     *
     * Ответ `200 ok` не занимает бюджет: для платформ, где HTTP-ответ — только
     * подтверждение, поведение и память прежние. Бюджет нужен протоколам, где
     * ответ несёт содержимое (Telegram `telegram_webhook_reply`, Discord/Slack-like
     * адаптеры): тело ответа хранится час, чтобы повтор получил его без повторного
     * выполнения handler'а. Один ответ ограничен 64 КБ; более крупный не
     * воспроизводится (повтор получит `503` и обработается заново). При исчерпании
     * бюджета новые ответы тоже не сохраняются — в `warn.log` пишется одно
     * предупреждение. `0` отключает сохранение содержимого: повторы таких доставок
     * обрабатываются заново. Допустимо целое число от 0 до 268 435 456; неверное
     * значение не ломает дедупликацию — действует значение по умолчанию.
     *
     * Внешний провайдер (`bot.setCoordination`) хранит ответы по своему контракту;
     * этот бюджет относится только к встроенной in-memory реализации.
     *
     * @defaultValue 16777216 (16 МиБ)
     *
     * @example
     * ```ts
     * // Больше content-ответов в окне дедупликации
     * bot.setAppConfig({ deliveryDedupResponseBytes: 64 * 1024 * 1024 });
     * ```
     */
    deliveryDedupResponseBytes?: number;
    /**
     * Формат встроенного логгера (консоль и файлы `logs/error.log`/`warn.log`).
     *
     * - `'text'` (по умолчанию) — человекочитаемый вывод.
     * - `'json'` — одна строка JSON на запись (`{time, level, msg, meta?, stack?}`):
     *   формат для агрегаторов (Loki, ELK, Datadog, Yandex Cloud Logging), где
     *   парсить свободный текст регулярками нельзя. Маскирование секретов и
     *   файловая ротация работают в обоих форматах одинаково; сообщения самого
     *   конвейера логирования (пауза записи, недоступный диск) остаются
     *   человекочитаемыми в stderr.
     *
     * Опция не затрагивает свой логгер (`setLogger`) и метрики
     * (`logger.metric`) — их форматом управляет их собственная реализация.
     *
     * @defaultValue 'text'
     *
     * @example
     * ```ts
     * bot.setAppConfig({ logFormat: 'json' });
     * // {"time":"2026-11-21T10:00:00.000Z","level":"error","msg":"DB недоступна","meta":{"host":"db"}}
     * ```
     */
    logFormat?: 'text' | 'json';
    /**
     * Автоматический индикатор «печатает» при приёме запроса в обработку.
     *
     * С включённой опцией ядро само показывает «печатает» (capability `sendTyping`
     * адаптера: Telegram, VK, MAX), как только запрос принят в обработку — до
     * middleware и бизнес-логики. Запросы, которые обработка не проходит
     * (очередь `drop`/`latest` без исполнения, shortcut-ответы), индикатор
     * не показывают: он честный. Без опции — «печатает» показывает только
     * разработчик: `bot.typing()` разово или `bot.streaming()` на весь ответ.
     *
     * Действие индикатора недолговечно (~5 с у Telegram) и не обновляется:
     * для долгой подготовки ответа используйте `bot.streaming()`.
     *
     * @defaultValue false
     *
     * @example
     * ```ts
     * bot.setAppConfig({ autoTyping: true });
     * ```
     */
    autoTyping?: boolean;
    /**
     * Путь к файлу с переменными окружения(.env).
     * Если указан путь к .env-файлу, фреймворк попытается загрузить переменные из него. Если файл не найден — используются переменные из process.env.
     * Также если передать значение `local`, то данные будут взяты из `process.env`
     */
    env?: string;

    /**
     * Токены и секреты платформ: ключ верхнего уровня — имя платформы
     * (`telegram`, `vk`, `marusia`…), внутри — поля адаптера (`token`,
     * `webhookSecret`, `speech_kit_token` и др.).
     *
     * Заполняйте из `.env`/`process.env` или через `setAppConfig()`, не храните
     * значения в коде. Поле содержит секреты — не сериализуйте его в логи.
     */
    tokens?: ITokenPlatform;
}

/**
 * @interface IAppParam
 * Параметры приложения для платформ
 *
 * Содержит дополнительные параметры для платформ, а также тексты приветствия и помощи.
 *
 * @example
 * ```ts
 * const params: IAppParam = {
 *   welcome_text: 'Привет! Чем могу помочь?',
 *   help_text: 'Список доступных команд: ...',
 *   intents: [
 *     {
 *       name: 'greeting',
 *       slots: ['привет', 'здравствуй'],
 *       is_pattern: false
 *     }
 *   ]
 * };
 * ```
 *
 * @group Основное
 */
export interface IAppParam {
    /**
     * Флаг, указывающий на то, что для работы приложения необходима авторизация.
     * Сам способ авторизации обрабатывается на стороне платформы.
     * В случае если платформа не поддерживает механизм авторизации, саму авторизацию может реализовать разработчик приложения
     */
    isAuthUser?: boolean;

    /**
     * Текст приветствия
     *
     * Может быть строкой или массивом вариантов.
     */
    welcome_text?: string | string[];

    /**
     * Текст помощи
     *
     * Может быть строкой или массивом вариантов.
     */
    help_text?: string | string[];
    /**
     * Текст, который будет показан, если подходящие команды не найдены
     *
     * Может быть строкой или массивом вариантов.
     */
    empty_text?: string | string[];

    /**
     * Массив интентов (команд) приложения
     *
     *
     * @example
     * ```ts
     * intents: [
     *   {
     *     name: 'greeting',
     *     slots: [
     *       '\\bпривет\\b',                // Точное совпадение слова
     *       '\\bпривет[^\\s]+\\b',         // Начало слова (например, "привет" найдет "приветствие")
     *       '\\b(\\d{3})\\b',              // Числа от 100 до 999
     *       'привет \\d друг',             // Шаблон с числом между словами
     *       /\b\d{1,3}\b/                  // Число из 1–3 цифр
     *     ],
     *     is_pattern: true
     *   }
     * ]
     * ```
     *
     * @remarks
     * **Внимание к безопасности регулярных выражений:**
     * Фреймворк автоматически проверяет на ReDoS слоты всех интентов: при
     * `is_pattern: true` — все слоты (строки компилируются как регулярки), без
     * `is_pattern` — слоты-RegExp. В зависимости от режима работы приложения:
     * - `strict_prod` — опасные слоты отключаются (исключаются) с ошибкой в логах; интент
     *   сохраняется с безопасными слотами, а если опасны все — интент отбрасывается целиком.
     * - `prod` — проверка выполняется, но выражение не удаляется и используется как есть
     *   (предупреждение при установленном `re2`, ошибка в логах без него).
     * - `dev` — то же, что и `prod`: проверка выполняется, выражение не удаляется.
     *
     * Рекомендуется тестировать регулярные выражения в режиме `dev` перед выкаткой в продакшн.
     *
     * @see `Bot.setAppMode()` — метод для настройки режима работы приложения.
     */
    intents: IAppIntent[] | null;

    /**
     * UTM-метка для ссылок: если не задана — метки не добавляются; `null` — добавлять
     * стандартные utm_source=umbot&utm_medium=cpc&utm_campaign=phone; строка — свои метки.
     *
     * @defaultValue '' — ссылки сохраняются как есть
     */
    utm_text?: string | null;
}

/**
 * Общий интерфейс для плагина-объекта с методом `getData`.
 * `TArgs` — кортеж типов аргументов, `TResult` — тип возвращаемого значения.
 */
export interface IAppPlugin<TArgs extends unknown[] = unknown[], TResult = unknown> {
    /**
     * Основной метод плагина. Вызывается с аргументами, зависящими от типа плагина.
     */
    getData: (...args: TArgs) => TResult;
}

/**
 * Альтернативный способ задать плагин — через функцию.
 */
export type IAppPluginFn<TArgs extends unknown[] = unknown[], TResult = unknown> = (
    ...args: TArgs
) => TResult;

/**
 * Общий тип, который объединяет IAppPlugin и IAppPluginFn
 */
export type TAppPluginData<TArgs extends unknown[] = unknown[], TResult = unknown> =
    IAppPlugin<TArgs, TResult> | IAppPluginFn<TArgs, TResult>;

/**
 * Контекст вызова NLU-провайдера: пятый аргумент слота `plugins.nlu`.
 *
 * `signal` отменяется, когда истёк `nluTimeoutMs`: провайдер может передать его
 * в `fetch`/HTTP-клиент, чтобы не оставлять запрос висеть после таймаута.
 * `AbortController` создаётся лениво — только если провайдер прочитал `signal`.
 *
 * @example
 * ```ts
 * appContext.plugins.nlu = async (text, platformNlu, platform, request, { signal }) => {
 *     const res = await fetch(`${NLU_URL}?text=${encodeURIComponent(text)}`, { signal });
 *     return { ...platformNlu, ...(await res.json()) };
 * };
 * ```
 *
 * @group Основное
 */
export interface INluProviderContext {
    /** Сигнал отмены по таймауту `nluTimeoutMs`; не отменяется у синхронного вызова. */
    readonly signal: AbortSignal;
}

/**
 * Тип для подключения любого пользовательского плагина.
 */
export type AnyPluginData =
    | TAppPluginData<[key: string, ...params: unknown[]], string> // i18n
    | TAppPluginData<
          [
              text: string,
              platformNlu: INlu,
              platform: string,
              request: unknown,
              context: INluProviderContext,
          ],
          INlu | Promise<INlu>
      > // nlu
    | TAppPluginData<[], RegExpConstructor> // regExp
    | TAppPluginData;

/**
 * Реестр слотов плагинов приложения.
 *
 * Слоты `i18n`, `nlu` и `regExp` по умолчанию не заданы: их заполняет плагин
 * в `IPlugin.init()` или приложение до первого запроса. Остальные имена —
 * произвольные слоты расширений. Слот — объект с `getData(...)` или функция
 * с той же сигнатурой; сигнатуры полей перечислены ниже.
 *
 * NLU-провайдер получает пятым аргументом `{ signal }` и может вернуть
 * `Promise<INlu>`: результат ожидается до `nluTimeoutMs`, при ошибке или
 * таймауте платформенный NLU сохраняется.
 *
 * @example
 * ```ts
 * import type { AppContext, IPlugin, INlu } from 'umbot';
 *
 * declare const translations: Record<string, string>;
 * declare const detectIntent: (text: string) => string;
 *
 * class MyPlugin implements IPlugin {
 *     init(appContext: AppContext): void {
 *         appContext.plugins.i18n = (key: string) => translations[key] ?? key;
 *         appContext.plugins.nlu = (text: string, platformNlu: INlu): INlu => ({
 *             ...platformNlu,
 *             intents: { ...platformNlu.intents, [detectIntent(text)]: { slots: [] } },
 *         });
 *     }
 *
 *     destroy(): void {}
 * }
 * ```
 *
 * @group Основное
 */
export interface TAppPlugin {
    /**
     * Плагин интернационализации.
     * Вызывается как: `plugins.i18n?.getData('greeting', user)`
     * или, если функция: `plugins.i18n?.('greeting', user)`
     */
    i18n?: TAppPluginData<[key: string, ...params: unknown[]], string>;
    /**
     * Плагин NLU.
     *
     * Принимает:
     * - `text` — нормализованный `userCommand` (нижний регистр, обрезан); если он пуст —
     *   `originalUserCommand`;
     * - `platformNlu` — NLU платформы: `tokens`, `entities`, `intents` (в Алисе — `request.nlu`);
     * - `platform` — имя платформы (например, 'alisa', 'telegram');
     * - `request` — оригинальный объект запроса от платформы;
     * - `context` — `{ signal }` для отмены внешнего запроса по `nluTimeoutMs`.
     *
     * Результат заменяет платформенный NLU (`setNlu(result, true)`), а не дополняет
     * его автоматически: чтобы сохранить исходные поля, верните `{ ...platformNlu, ... }`
     * (см. пример ниже).
     *
     * Результат может быть синхронным `INlu` или `Promise<INlu>`. Асинхронный
     * провайдер ожидается до middleware и поиска команд; при таймауте или ошибке
     * платформенный NLU сохраняется, запрос продолжает обработку. Синхронный
     * провайдер промис не создаёт.
     *
     * @example
     * ```ts
     * // Намерение добавляется в карту intents — поля intent в INlu нет.
     * nlu: (text, platformNlu) => ({
     *     ...platformNlu,
     *     intents: { ...platformNlu.intents, [detectIntent(text)]: { slots: [] } },
     *     entities: extractEntities(text),
     * });
     * ```
     *
     * @example
     * ```ts
     * // Асинхронный внешний NLU: signal отменяет fetch по nluTimeoutMs
     * nlu: async (text, platformNlu, platform, request, { signal }) => {
     *     const res = await fetch(`${NLU_URL}?text=${encodeURIComponent(text)}`, { signal });
     *     return { ...platformNlu, ...(await res.json()) };
     * };
     * ```
     */
    nlu?: TAppPluginData<
        [
            text: string,
            platformNlu: INlu,
            platform: string,
            request: unknown,
            context: INluProviderContext,
        ],
        INlu | Promise<INlu>
    >;
    /**
     * Плагин для получения конструктора регулярных выражений.
     * Вызывается **без аргументов**: `plugins.regExp?.getData()` или `plugins.regExp?.()`
     */
    regExp?: TAppPluginData<[], RegExpConstructor>;

    /**
     * Произвольные пользовательские плагины.
     * Каждый — либо объект с `getData`, либо функция.
     */
    [name: string]: AnyPluginData | undefined;
}
