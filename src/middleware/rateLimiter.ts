// middleware/rateLimiter.ts
import { BotController } from '../controller';
import { AppContext, MiddlewareNext } from '../core';

declare module '../controller/BotController' {
    interface IPlatformOptions {
        /**
         * Флаг, который выставляется middleware `rateLimiter()` перед выбросом
         * исключения о переполнении очереди. Позволяет middleware и обработчику
         * запроса понять, что запрос отклонён по перегрузке, а не упал из-за
         * ошибки в бизнес-логике. В responseCb контроллер не передаётся.
         */
        rateLimitOverflow?: boolean;
    }
}

/**
 * Ошибка переполнения очереди rateLimiter.
 *
 * Выбрасывается, когда очередь запросов одного пользователя превысила
 * `maxQueueSize`. Ядро перехватывает исключения middleware и обрабатывает их
 * как «обработка прервана» (платформа получает 200), поэтому по классу ошибки
 * и флагу `platformOptions.rateLimitOverflow` приложение может отличить
 * осознанный отказ из-за перегрузки от ошибки в бизнес-логике.
 */
export class RateLimitQueueOverflowError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'RateLimitQueueOverflowError';
    }
}

interface QueueItem {
    resolve: () => void;
    reject: (err: Error) => void;
    task: () => Promise<void>;
}

interface PlatformState {
    queue: QueueItem[];
    processing: boolean;
    lastReset: number; // время последнего сброса счётчика (мс)
    count: number; // количество запросов за текущую секунду
    lastActivity: number; // время последней активности (для очистки)
    /**
     * Запись вытеснена из хранилища (eviction/destroy) и больше не обслуживается.
     * Нужна, чтобы processQueue не исполнял задачи вытесненной записи: их промисы
     * уже отклонены, а новый запрос того же ключа создаёт отдельную запись.
     */
    dead: boolean;
    /** Причина остановки записи: вытеснение или destroyRateLimiter */
    deadReason: 'evicted' | 'destroyed' | null;
    /** Платформа записи */
    platform: string;
    /** Ключ счётчика внутри платформы (userId или результат getKey) */
    key: string;
    /** Запись, активная раньше (список по давности активности) */
    prev: PlatformState | null;
    /** Запись, активная позже */
    next: PlatformState | null;
    /** Таймер ожидания окна очереди; ref'd, пока в очереди есть задачи */
    waitTimer: ReturnType<typeof setTimeout> | null;
    /** Разрешает ожидание таймера при вытеснении или уничтожении записи */
    waitResolve: (() => void) | null;
}

/**
 * Состояния одного инстанса rateLimiter.
 *
 * Две карты (платформа → ключ) вместо ключа `платформа:userId`: поиск по
 * свежесклеенной строке длиннее 12 символов в V8 в разы дороже. Список по
 * давности активности делает вытеснение и очистку O(1) на запись вместо
 * полного обхода карты на каждый новый ключ.
 */
interface IStateStore {
    byPlatform: Map<string, Map<string, PlatformState>>;
    size: number;
    /** Самая давно активная запись */
    head: PlatformState | null;
    /** Последняя активная запись */
    tail: PlatformState | null;
}

/**
 * Максимальное число записей инстанса. При достижении лимита вытесняется самая старая
 * неактивная запись, а если таких нет — самая старая любая (см. findOldestState/getOrCreateState).
 */
const MAX_STATE_MAP_SIZE = 10000;

/**
 * Реестр всех созданных инстансов rateLimiter.
 * Хранит карту состояний и интервал очистки каждого инстанса, чтобы
 * destroyRateLimiter мог освободить ресурсы всех инстансов, а не только последнего.
 */
interface IRateLimiterInstance {
    store: IStateStore;
    cleanupInterval: ReturnType<typeof setInterval> | null;
}

/**
 * Отмечает активность записи: обновляет время и переносит её в конец списка.
 * @param store Хранилище состояний
 * @param st Запись
 */
function touch(store: IStateStore, st: PlatformState): void {
    st.lastActivity = Date.now();
    if (st.dead || store.tail === st) {
        return;
    }
    unlink(store, st);
    st.prev = store.tail;
    if (store.tail) {
        store.tail.next = st;
    } else {
        store.head = st;
    }
    store.tail = st;
}

/**
 * Исключает запись из списка давности (из карт не удаляет).
 * @param store Хранилище состояний
 * @param st Запись
 */
function unlink(store: IStateStore, st: PlatformState): void {
    if (st.prev) {
        st.prev.next = st.next;
    } else if (store.head === st) {
        store.head = st.next;
    }
    if (st.next) {
        st.next.prev = st.prev;
    } else if (store.tail === st) {
        store.tail = st.prev;
    }
    st.prev = null;
    st.next = null;
}

/**
 * Удаляет запись из карт и списка.
 * @param store Хранилище состояний
 * @param st Запись
 */
function removeState(store: IStateStore, st: PlatformState): void {
    unlink(store, st);
    const map = store.byPlatform.get(st.platform);
    if (map?.get(st.key) === st) {
        map.delete(st.key);
        store.size--;
    }
}
const limiterInstances = new Set<IRateLimiterInstance>();

/** Текст ошибки отклонения задачи вытесненной записи. */
const EVICTION_ERROR = 'rateLimiter: eviction due to overflow';

/** Длина окна лимита, мс. */
const WINDOW_MS = 1000;

/**
 * Сбрасывает счётчик окна, только если окно действительно истекло. Единственное
 * место сброса: и вход middleware, и очередь видят одно и то же состояние окна,
 * поэтому свежий запрос и пачка не получают по полному лимиту дважды.
 * @param st Запись пользователя
 * @param now Текущее время, мс
 */
function resetWindowIfElapsed(st: PlatformState, now: number): void {
    if (now - st.lastReset >= WINDOW_MS) {
        st.count = 0;
        st.lastReset = now;
    }
}

/**
 * Нормализует лимит из адаптера платформы: целое число ≥ 1, иначе 0 (отключено).
 * @param raw Значение `platforms[platform].limit`
 * @returns Лимит запросов в секунду или 0
 */
function normalizeAdapterLimit(raw: unknown): number {
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
        return 0;
    }
    return Math.max(1, Math.floor(raw));
}

/**
 * Пауза перед следующим окном лимита. Таймер остаётся ref'd: пока в очереди
 * есть задачи, процесс не должен завершиться, не выполнив ожидающие запросы.
 * @param st Запись пользователя
 * @param ms Время ожидания, мс
 * @returns Промис завершения паузы
 */
function waitQueue(st: PlatformState, ms: number): Promise<void> {
    return new Promise((resolve) => {
        const done = (): void => {
            st.waitTimer = null;
            st.waitResolve = null;
            resolve();
        };
        st.waitResolve = done;
        st.waitTimer = setTimeout(done, ms);
    });
}

/**
 * Снимает ожидание активной очереди при вытеснении или уничтожении записи,
 * чтобы мёртвая запись не удерживала процесс ref-таймером.
 * @param st Запись пользователя
 */
function cancelQueueWait(st: PlatformState): void {
    if (st.waitTimer !== null) {
        clearTimeout(st.waitTimer);
        st.waitTimer = null;
    }
    const resolve = st.waitResolve;
    st.waitResolve = null;
    resolve?.();
}

/**
 * Отклоняет элементы очереди начиная с индекса `from`. Ошибка пользовательского
 * обработчика `reject` не должна ломать цикл отклонения остальных задач.
 * @param items Массив или очередь задач
 * @param from Первый индекс для отклонения
 * @param error Причина отказа
 */
function rejectItems(items: readonly QueueItem[], from: number, error: Error): void {
    for (let i = from; i < items.length; i++) {
        const item = items[i];
        if (!item) {
            continue;
        }
        try {
            item.reject(error);
        } catch {
            // По контракту rejected-promise не должен ронять обработку очереди.
        }
    }
}

/**
 * Исполняет пачку запросов из очереди в пределах лимита окна.
 * Необработанный остаток пачки отклоняется в finally, чтобы вызывающий не завис.
 * @param store Хранилище состояний
 * @param st Запись пользователя
 * @param batch Задачи, взятые из очереди
 * @param limit Лимит запросов за секунду
 * @param appContext Контекст для логирования ошибок
 */
async function processBatch(
    store: IStateStore,
    st: PlatformState,
    batch: QueueItem[],
    limit: number,
    appContext: AppContext,
): Promise<void> {
    let nextIndex = 0;
    try {
        for (let i = 0; i < batch.length; i++) {
            const item = batch[i];
            if (!item) {
                nextIndex = i + 1;
                continue;
            }
            if (st.dead) {
                break;
            }
            // Задача могла выполняться дольше окна — счётчик мог уже устареть.
            resetWindowIfElapsed(st, Date.now());
            // Свежие запросы, приходящие параллельно с пачкой, занимают тот же
            // счётчик. Без проверки за окно исполнялось до limit задач из пачки +
            // до limit свежих — реальный rps вдвое превышал лимит платформы.
            if (st.count >= limit) {
                st.queue.unshift(...batch.slice(i));
                nextIndex = batch.length;
                break;
            }
            st.count++;
            nextIndex = i + 1;
            try {
                await item.task();
            } catch (err) {
                appContext.logError(
                    `rateLimited - произошла ошибка при обработке. Ошибка: ${(err as Error).message}`,
                    { err },
                );
            }
            touch(store, st);
            const pause = Math.ceil(WINDOW_MS / limit) - 1;
            if (st.queue.length > 0 && pause > 0) {
                // -1 для подстраховки
                await waitQueue(st, pause);
            }
        }
    } finally {
        // Задачи, уже вынутые в локальную пачку, не видны evictEntry.
        // При вытеснении или исключении они обязаны получить reject.
        if (nextIndex < batch.length) {
            rejectItems(
                batch,
                nextIndex,
                new Error(
                    st.dead
                        ? st.deadReason === 'destroyed'
                            ? 'Rate limiter destroyed'
                            : EVICTION_ERROR
                        : 'rateLimiter: queue processing interrupted',
                ),
            );
        }
    }
}

async function processQueue(
    store: IStateStore,
    st: PlatformState,
    limit: number,
    appContext: AppContext,
): Promise<void> {
    try {
        while (st.queue.length > 0 && !st.dead) {
            const now = Date.now();
            resetWindowIfElapsed(st, now);
            if (st.count >= limit) {
                // Окно исчерпано (в том числе свежими запросами): ждём его конца
                // и пересчитываем состояние — его мог сбросить свежий запрос.
                await waitQueue(st, Math.max(1, WINDOW_MS - (now - st.lastReset)));
                if (st.dead) {
                    return;
                }
                continue;
            }
            const free = limit - st.count;
            const batch = st.queue.splice(0, Math.min(free, st.queue.length));
            if (batch.length === 0) {
                continue;
            }
            await processBatch(store, st, batch, limit, appContext);
        }
    } finally {
        // Обновляем lastActivity после завершения обработки очереди
        touch(store, st);

        // Критически важная проверка: за время выхода из цикла в очередь могли
        // подкинуть новые задачи. Перезапускаем обработку, не сбрасывая флаг
        // processing, иначе Promise мог навсегда зависнуть в очереди.
        // Для вытесненной (dead) записи перезапуск запрещён.
        if (!st.dead && st.queue.length > 0) {
            processQueue(store, st, limit, appContext).catch((e) => {
                appContext.logError(
                    `rateLimiter: Произошла ошибка при обработке очереди: ${e.message}`,
                    { error: e },
                );
            });
        } else if (st.queue.length === 0 || st.dead) {
            st.processing = false;
        }
    }
}

function startCleanupFn(
    store: IStateStore,
    inactivityTimeout: number,
): ReturnType<typeof setInterval> | null {
    if (inactivityTimeout === Number.POSITIVE_INFINITY) {
        return null;
    }
    return setInterval(
        () => {
            const now = Date.now();
            // Список упорядочен по lastActivity: дальше первой свежей записи
            // все записи свежее — обход останавливается на ней.
            let st = store.head;
            while (st && now - st.lastActivity > inactivityTimeout) {
                const next = st.next;
                if (st.queue.length === 0 && !st.processing) {
                    removeState(store, st);
                }
                st = next;
            }
        },
        Math.max(1, Math.min(inactivityTimeout / 2, 30000)),
    ).unref();
}

/**
 * Ищет самую старую неактивную запись (LRU): обход с головы списка давности,
 * записи с очередью или идущей обработкой пропускаются.
 *
 * Важно: число записей ограничено MAX_STATE_MAP_SIZE (10 000), ключ — `platform:userId`.
 * На платформах без подписи вебхука (Алиса/Маруся) userId контролируется
 * отправителем: при хранилище, целиком заполненном атакующими ключами,
 * вытесняется самая старая запись — в том числе легитимного пользователя.
 * Его ожидающие промисы отклоняются обычной `Error` (`rateLimiter: eviction due to overflow`),
 * а флаг `rateLimitOverflow` при вытеснении не выставляется.
 * Это осознанный компромисс против неограниченного роста памяти; альтернатива —
 * внешний лимитер (Redis) для мультисерверных конфигураций.
 *
 * @param store Хранилище состояний
 * @returns Запись для вытеснения или null, если хранилище пусто
 */
function findOldestState(store: IStateStore): PlatformState | null {
    for (let st = store.head; st; st = st.next) {
        // Не вытесняем запись, которая прямо сейчас обрабатывает очередь:
        // её промисы отклонятся, но цикл продолжит исполнять задачи, и новый
        // запрос того же ключа создаст вторую параллельную очередь.
        if (!st.processing && st.queue.length === 0) {
            return st;
        }
    }
    // Если свободных записей нет совсем — вытесняем самую старую из любых,
    // иначе хранилище будет расти без ограничений.
    return store.head;
}

/**
 * Удаляет запись, отклоняя все ожидающие в её очереди промисы.
 * @param store Хранилище состояний
 * @param old Запись для удаления
 */
function evictEntry(store: IStateStore, old: PlatformState): void {
    // Помечаем запись мёртвой ДО отклонения промисов: иначе работающий
    // processQueue продолжил бы исполнять задачи уже вытесненной записи.
    old.dead = true;
    old.deadReason = 'evicted';
    const queue = old.queue;
    old.queue = [];
    rejectItems(queue, 0, new Error(EVICTION_ERROR));
    cancelQueueWait(old);
    removeState(store, old);
}

/**
 * Возвращает состояние для ключа, создавая новую запись при необходимости.
 * При переполнении вытесняет самую старую неактивную запись.
 * @param store Хранилище состояний
 * @param platform Платформа
 * @param key Ключ внутри платформы (userId или результат getKey)
 * @returns Состояние счётчика и очереди
 */
function getOrCreateState(store: IStateStore, platform: string, key: string): PlatformState {
    let map = store.byPlatform.get(platform);
    if (map === undefined) {
        map = new Map();
        store.byPlatform.set(platform, map);
    }
    let st = map.get(key);
    if (!st) {
        // Защита от переполнения: вытесняем самую старую неактивную запись
        // (LRU) вместо полного отказа от ограничения — так защита не снимается
        // молча (fail-open) под нагрузкой от множества уникальных userId.
        if (store.size >= MAX_STATE_MAP_SIZE) {
            const oldest = findOldestState(store);
            if (oldest !== null) {
                evictEntry(store, oldest);
            }
        }
        const now = Date.now();
        st = {
            queue: [],
            processing: false,
            lastReset: now,
            count: 0,
            lastActivity: now,
            dead: false,
            deadReason: null,
            platform,
            key,
            prev: null,
            next: null,
            waitTimer: null,
            waitResolve: null,
        };
        map.set(key, st);
        store.size++;
    }
    return st;
}

/**
 * Проверяет параметры rateLimiter на корректность до создания состояния.
 * @param maxQueueSize Максимальный размер очереди
 * @param inactivityTimeout Время жизни неактивной записи, мс
 * @param getKey Резолвер ключа лимита
 * @param limit Явный лимит запросов в секунду
 */
function validateRateLimiterOptions(
    maxQueueSize: number,
    inactivityTimeout: number,
    getKey: ((ctx: BotController) => string) | undefined,
    limit: number | null | undefined,
): void {
    if (!Number.isInteger(maxQueueSize) || maxQueueSize < 0) {
        throw new RangeError('rateLimiter: maxQueueSize должен быть целым числом >= 0.');
    }
    if (
        typeof inactivityTimeout !== 'number' ||
        Number.isNaN(inactivityTimeout) ||
        inactivityTimeout <= 0
    ) {
        throw new RangeError(
            'rateLimiter: inactivityTimeout должен быть положительным числом миллисекунд или Infinity (без очистки).',
        );
    }
    if (getKey !== undefined && getKey !== null && typeof getKey !== 'function') {
        throw new TypeError('rateLimiter: getKey должен быть функцией.');
    }
    if (limit !== undefined && limit !== null && !Number.isInteger(limit)) {
        throw new RangeError(
            'rateLimiter: limit должен быть целым положительным числом; 0, null или отрицательное отключают ограничение.',
        );
    }
}

/**
 * Создаёт middleware для ограничения частоты входящих запросов (rate limiting) на уровне платформы.
 *
 * **Для чего используется:**
 * Некоторые платформы (например, Max, Telegram, VK, Viber — их адаптеры задают
 * `limit = 30`) имеют ограничение на количество отправляемых запросов в секунду.
 * Данный middleware защищает от превышения этого лимита, автоматически задерживая
 * запросы, если они поступают слишком часто.
 *
 * **Как это работает:**
 * - Лимит берётся из свойства `limit` адаптера платформы (`platformAdapter.limit`).
 *   Если свойство не задано или равно 0, ограничение не применяется.
 * - Для каждой комбинации `{platform}:{userId}` ведётся отдельная очередь и счётчик запросов.
 * - Счётчик обнуляется при первом запросе спустя секунду после предыдущего сброса,
 *   что позволяет соблюдать лимит в секундном (фиксированном) окне.
 * - Если лимит исчерпан, запрос помещается в очередь и будет выполнен, когда появится свободное «окно».
 * - Очередь имеет максимальный размер (`maxQueueSize`); при переполнении выбрасывается
 *   исключение {@link RateLimitQueueOverflowError}, а в `ctx.platformOptions.rateLimitOverflow`
 *   выставляется флаг: исключение перехватывается ядром как «обработка прервана» (платформа
 *   получит 200), поэтому флаг — способ понять, что запрос отклонён из-за перегрузки.
 * - Если после задачи в очереди остались ожидающие запросы, выдерживается пауза
 *   ⌈1000/limit⌉ − 1 мс; запросы одной пачки (до limit) выполняются подряд.
 * - Неактивные записи (без запросов дольше `inactivityTimeout`) автоматически удаляются из памяти.
 *
 * **Важные особенности:**
 * - Middleware применяется **только к входящим запросам** (webhook). Для исходящих уведомлений
 *   ограничение нужно реализовывать непосредственно в адаптерах платформ.
 * - Счётчик ведётся отдельно для каждой пары `{platform}:{userId}`, то есть ограничивается
 *   частота запросов **одного пользователя**, а не суммарная нагрузка на бота.
 * - Запрос, попавший в очередь, ждёт окончания текущего секундного окна — от 0 до 1 с,
 *   а при длинной очереди несколько окон. У платформ есть свой тайм-аут на ответ вебхука
 *   (у Алисы — около 4,5 секунды, внутренний порог `MAX_TIME_REQUEST` — 3,9 с), поэтому включайте middleware осознанно:
 *   при срабатывании лимита платформа может не дождаться ответа.
 * - Функцию необходимо **вызвать** при подключении: `bot.use(rateLimiter())`.
 * - Таймеры ожидания очереди удерживают процесс, пока есть невыполненные запросы; служебный
 *   таймер очистки использует `unref()` и не блокирует выход процесса в простое.
 *
 * @param maxQueueSize - Максимальное количество ожидающих запросов в очереди для одного ключа (по умолчанию 100).
 *                       Целое число ≥ 0; при превышении очередь перестаёт принимать новые запросы
 *                       и выбрасывается исключение. Иначе — `RangeError`.
 * @param inactivityTimeout - Время в миллисекундах, после которого запись (очередь + счётчик) удаляется,
 *                            если не было активности. Положительное число или `Infinity` (без очистки),
 *                            по умолчанию 60000 (1 минута). Отрицательное, `0`, `NaN` — `RangeError`.
 * @param getKey - Ключ счётчика для запроса. По умолчанию `{platform}:{userId}`. На платформах
 *                 без подписи вебхука (Алиса, Маруся, SmartApp) и без заданного секрета `userId`
 *                 задаёт отправитель: меняя его, атакующий обходит лимит на пользователя. Ключ
 *                 `ctx => ctx.appType ?? ''` ограничивает суммарную нагрузку на платформу.
 *                 Не функция — `TypeError`.
 * @param limit - Явный лимит запросов в секунду, перекрывающий `limit` адаптера платформы.
 *                Нужен для платформ, у которых адаптер не задаёт исходящий лимит API
 *                (Алиса, Маруся, SmartApp): без него middleware такие запросы не ограничивает.
 *                Целое число: положительное задаёт лимит, `0`, `null` или отрицательное отключают ограничение.
 *                Дробное, `NaN` и `Infinity` отклоняются с `RangeError`. Дробный `limit` из адаптера
 *                платформы округляется вниз до целого ≥ 1, некорректный — отключает ограничение.
 * @returns Middleware-функцию для использования в `bot.use()`.
 *
 * @example
 * ```ts
 * import { Bot } from 'umbot';
 * import { rateLimiter } from 'umbot/middleware';
 *
 * const bot = new Bot();
 * // Подключаем middleware с параметрами по умолчанию
 * bot.use(rateLimiter());
 *
 * // Или с кастомными настройками
 * bot.use(rateLimiter(200, 120000));
 *
 * // Общий лимит на платформу, а не на пользователя
 * bot.use(rateLimiter(100, 60000, (ctx) => ctx.appType ?? ''));
 *
 * // Явный лимит для платформы, у адаптера которой нет своего limit
 * bot.use(rateLimiter(100, 60000, (ctx) => ctx.appType ?? '', 30));
 * ```
 *
 * @remarks
 * Чтобы лимит заработал для вашей платформы, добавьте в соответствующий адаптер публичное поле `limit`
 * или передайте его четвёртым аргументом:
 * ```ts
 * export class TelegramAdapter extends BasePlatformAdapter {
 *   public limit = 30;
 *   // ...
 * }
 * ```
 */
export function rateLimiter(
    maxQueueSize = 100,
    inactivityTimeout = 60000,
    getKey?: (ctx: BotController) => string,
    limit?: number | null,
): (ctx: BotController, next: MiddlewareNext) => Promise<void> {
    validateRateLimiterOptions(maxQueueSize, inactivityTimeout, getKey, limit);
    const store: IStateStore = { byPlatform: new Map(), size: 0, head: null, tail: null };
    const instance: IRateLimiterInstance = {
        store,
        cleanupInterval: null,
    };
    limiterInstances.add(instance);
    instance.cleanupInterval = startCleanupFn(store, inactivityTimeout);

    return async (ctx: BotController, next: MiddlewareNext) => {
        const platform = ctx.appType;
        const userId = ctx.userId || 'um_unknown';

        if (!platform) {
            return next();
        }

        const effectiveLimit =
            limit !== undefined
                ? typeof limit === 'number' && limit > 0
                    ? limit
                    : 0
                : normalizeAdapterLimit(ctx.appContext.platforms[platform]?.limit);
        if (effectiveLimit <= 0) {
            return next();
        }

        const st = getOrCreateState(store, platform, getKey ? getKey(ctx) : String(userId));
        touch(store, st);
        resetWindowIfElapsed(st, st.lastActivity);
        if (st.count < effectiveLimit) {
            st.count++;
            return next();
        }
        if (st.queue.length >= maxQueueSize) {
            // Флаг позволяет вызывающему коду (например, в responseCb webhookHandle)
            // отличить осознанный отказ из-за перегрузки от ошибки в бизнес-логике.
            ctx.platformOptions.rateLimitOverflow = true;
            throw new RateLimitQueueOverflowError(
                `rateLimit - Превышено ограничение на размер очереди. Убедитесь, что значение указано корректно, текущее значение - ${maxQueueSize}.`,
            );
        }

        return new Promise<void>((resolve, reject) => {
            st.queue.push({
                resolve,
                reject,
                task: async () => {
                    try {
                        await next();
                        resolve();
                    } catch (err) {
                        reject(err instanceof Error ? err : new Error(String(err)));
                    } finally {
                        // Обновляем lastActivity после завершения задачи, чтобы запись не удалили, пока она ещё работает
                        touch(store, st);
                    }
                },
            });

            // Запускаем обработчик очереди, если он ещё не запущен
            if (!st.processing) {
                st.processing = true;
                processQueue(store, st, effectiveLimit, ctx.appContext).catch((e) => {
                    ctx.appContext.logError(
                        `rateLimiter: Произошла ошибка при обработке очереди: ${e.message}`,
                        { error: e },
                    );
                });
            }
        });
    };
}

/**
 * Помечает запись уничтоженной и отклоняет все ожидающие в её очереди промисы.
 * @param state Запись лимитера
 */
function rejectDestroyed(state: PlatformState): void {
    // Помечаем запись мёртвой, чтобы работающий processQueue не исполнял
    // задачи уничтоженного лимитера.
    state.dead = true;
    state.deadReason = 'destroyed';
    const queue = state.queue;
    state.queue = [];
    rejectItems(queue, 0, new Error('Rate limiter destroyed'));
    cancelQueueWait(state);
}

/**
 * Очищает все ресурсы всех созданных инстансов rateLimiter: интервалы очистки,
 * таймеры ожидания очереди и карты состояний.
 * Нужен для hot-reload и тестов: останавливает таймеры и отклоняет ожидающие промисы.
 * При обычном завершении процесса вызывать не обязательно: таймер ожидания живёт
 * только пока в очереди есть запросы, а интервал очистки использует unref().
 *
 * @example
 * ```ts
 * import { destroyRateLimiter } from 'umbot/middleware';
 *
 * // При завершении приложения
 * process.on('SIGTERM', () => {
 *     destroyRateLimiter();
 *     process.exit(0);
 * });
 * ```
 */
export function destroyRateLimiter(): void {
    for (const instance of limiterInstances) {
        if (instance.cleanupInterval) {
            clearInterval(instance.cleanupInterval);
            instance.cleanupInterval = null;
        }
        // Очищаем все очереди, отклоняя ожидающие промисы
        for (const map of instance.store.byPlatform.values()) {
            for (const state of map.values()) {
                rejectDestroyed(state);
            }
        }
        instance.store.byPlatform.clear();
        instance.store.size = 0;
        instance.store.head = null;
        instance.store.tail = null;
    }
    limiterInstances.clear();
}
