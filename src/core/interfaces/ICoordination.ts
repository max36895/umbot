/**
 * Контракты координации между инстансами.
 *
 * Очередь разговоров и дедупликация доставок по умолчанию живут в памяти
 * процесса. Для нескольких реплик или serverless их можно заменить внешней
 * реализацией (`bot.setCoordination`): Redis, БД или общий сервис.
 * Официальные реализации — отдельные пакеты `umbot-redis-coordination` и
 * `umbot-db-coordination` (публикация готовится вместе с umbot 3.2.0); здесь
 * только контракт, чтобы реализация не требовала правок ядра.
 *
 * @group Основное
 */
import type { AppContext } from '../AppContext';
import type { IAckEarly, IPlatformAdapter, TRunResult, TTurnConcurrencyMode } from './IBot';

/**
 * Ответ, которым ядро подтверждает или отклоняет повтор доставки.
 *
 * @example
 * ```ts
 * const response: IDeliveryResponse = { statusCode: 200, body: 'ok' };
 * ```
 */
export interface IDeliveryResponse {
    /** HTTP-статус ответа */
    statusCode: number;
    /** Тело ответа платформы */
    body: TRunResult | null;
    /** Дополнительные заголовки ответа */
    headers?: Record<string, string>;
}

/**
 * Дескриптор принятой доставки. Ядро передаёт его обратно в
 * {@link IDeliveryDedup.finish} и {@link IDeliveryDedup.setDeliveryAck},
 * поэтому реализация может хранить в нём собственное состояние (ключ Redis,
 * запись БД и т.п.).
 *
 * @example
 * ```ts
 * const handle: IDeliveryHandle = { platform: 'telegram', key: '12345' };
 * ```
 */
export interface IDeliveryHandle {
    /** Платформа доставки */
    readonly platform: string;
    /** Ключ доставки внутри платформы */
    readonly key: string;
}

/**
 * Повтор доставки, который не обрабатывается заново: ядро отвечает платформе
 * готовым ответом. `respond: null` — клиент уже отключился, отвечать не нужно.
 *
 * @example
 * ```ts
 * const duplicate: IDuplicateDelivery = { duplicate: true, respond: null };
 * ```
 */
export interface IDuplicateDelivery {
    /** Признак повтора */
    duplicate: true;
    /** Готовый ответ платформе или `null`, если отвечать некому */
    respond: IDeliveryResponse | null;
}

/**
 * Результат принятия доставки: дескриптор для {@link IDeliveryDedup.finish},
 * готовый ответ повтора или `null`, если адаптер не даёт ID доставки.
 *
 * @example
 * ```ts
 * const accepted: TDeliveryAcceptance = null; // дедупликация не применяется
 * ```
 */
export type TDeliveryAcceptance = IDeliveryHandle | IDuplicateDelivery | null;

/**
 * Дедупликация доставок вебхуков.
 *
 * Контракт повторяет поведение встроенной in-memory реализации: первая доставка
 * регистрируется, повтор ждёт её исхода или раннего ack, после сбоя сервера
 * запись забывается. Реализация для нескольких инстансов должна хранить ключи
 * и исходы в общем хранилище.
 *
 * `signal` — сигнал отключения клиента; допускается ленивая фабрика, чтобы
 * не создавать слушатель для обычной (не повторной) доставки.
 *
 * @example
 * ```ts
 * class RedisDeliveryDedup implements IDeliveryDedup {
 *     async accept(
 *         adapter: IPlatformAdapter,
 *         query: unknown,
 *     ): Promise<TDeliveryAcceptance> {
 *         const id = adapter.getDeliveryId?.(query);
 *         return id ? { platform: adapter.platformName, key: String(id) } : null;
 *     }
 *
 *     acceptEvent(adapter: IPlatformAdapter, event: string | object): TDeliveryAcceptance {
 *         return { platform: adapter.platformName, key: JSON.stringify(event) };
 *     }
 *
 *     setDeliveryAck(): void {
 *         // запись ack в общее хранилище
 *     }
 *
 *     finish(
 *         _delivery: IDeliveryHandle | null,
 *         _processed: boolean,
 *         response?: IDeliveryResponse | null,
 *     ): void {
 *         // запись исхода и ответа (response) в общее хранилище
 *     }
 *
 *     async destroy(): Promise<void> {
 *         // закрыть соединение
 *     }
 * }
 * ```
 */
export interface IDeliveryDedup {
    /**
     * Регистрирует доставку вебхука.
     * @param adapter Адаптер платформы запроса
     * @param query Разобранное тело запроса
     * @param body Тело запроса в исходном виде (для ключа без подписи)
     * @param signal Сигнал отключения клиента (или ленивая фабрика)
     * @returns Дескриптор доставки, готовый ответ повтора или `null`
     */
    accept(
        adapter: IPlatformAdapter,
        query: unknown,
        body: string | object,
        signal?: AbortSignal | (() => AbortSignal),
    ): TDeliveryAcceptance | Promise<TDeliveryAcceptance>;

    /**
     * Регистрирует логическое событие batch-конверта.
     * @param adapter Адаптер платформы
     * @param event Логическое событие конверта
     * @param signal Сигнал отключения клиента (или ленивая фабрика)
     * @returns Дескриптор события, готовый ответ повтора или `null`
     */
    acceptEvent(
        adapter: IPlatformAdapter,
        event: string | object,
        signal?: AbortSignal | (() => AbortSignal),
    ): TDeliveryAcceptance | Promise<TDeliveryAcceptance>;

    /**
     * Сохраняет разрешённый ранний ack исходной операции.
     * @param delivery Дескриптор доставки; `null` — доставка не регистрировалась, вызов можно игнорировать
     * @param ack Разрешённое раннее подтверждение
     */
    setDeliveryAck(delivery: IDeliveryHandle | null, ack: IAckEarly): void | Promise<void>;

    /**
     * Сообщает исход обработки доставки. После сбоя сервера запись забывается.
     *
     * `response` — HTTP-ответ, который ядро отправило платформе. Реализация
     * может сохранить его, чтобы повтор получил тот же ответ, а не `200 ok`.
     * `undefined` — ответ не передан: считайте его `200 ok` (ack-протокол или
     * ранний ack, который сохраняется отдельно). `null` — ответ невоспроизводим
     * (слишком большой, не сериализуется или бюджет памяти исчерпан); ядро
     * ответит повтору `503`, и следующий повтор обработает запрос заново.
     * Аргумент необязателен: провайдеры, которые не воспроизводят ответ,
     * могут его не передавать.
     *
     * @param delivery Дескриптор доставки; `null` — доставка не регистрировалась, вызов можно игнорировать
     * @param processed `false` — сбой сервера, повтор обрабатывается заново
     * @param response Ответ, отправленный платформе; `null` — сохранить его нельзя
     */
    finish(
        delivery: IDeliveryHandle | null,
        processed: boolean,
        response?: IDeliveryResponse | null,
    ): void | Promise<void>;

    /** Освобождает ресурсы провайдера при `bot.close()`. */
    destroy?(): void | Promise<void>;
}

/**
 * Задача выполнения запроса в очереди.
 *
 * `release` освобождает слот/блокировку; ядро вызывает её в `finally`
 * обработки запроса ровно один раз. Реализация очереди обязана передать
 * функцию задаче.
 *
 * @example
 * ```ts
 * import type { TRunResult, TTurnTask } from 'umbot';
 *
 * declare function handleTurn(): Promise<TRunResult>;
 *
 * const task: TTurnTask = async (release) => {
 *     try {
 *         return await handleTurn();
 *     } finally {
 *         await release();
 *     }
 * };
 * ```
 */
export type TTurnTask = (release: () => void | Promise<void>) => Promise<TRunResult>;

/**
 * Параметры очереди для одного запроса. Режим и пределы уже учитывают
 * голосовые платформы с ограниченным сроком ответа.
 *
 * @example
 * ```ts
 * import type { AppContext, ITurnQueueContext } from 'umbot';
 *
 * declare const appContext: AppContext;
 *
 * const context: ITurnQueueContext = {
 *     platform: 'telegram',
 *     sessionKey: '42_-1001',
 *     mode: 'serial',
 *     maxWait: 10000,
 *     maxQueue: 32,
 *     busyResponse: 'ok',
 *     appContext,
 * };
 * ```
 */
export interface ITurnQueueContext {
    /** Платформа запроса */
    readonly platform: string;
    /** Ключ разговорной сессии; всегда непустой — запросы без ключа в очередь не ставятся */
    readonly sessionKey: string;
    /** Режим `turnConcurrency`; для голосовых платформ уже приведён к `'wait'` */
    readonly mode: TTurnConcurrencyMode;
    /** Предел ожидания для `'wait'`, мс; уже ограничен сроком ответа платформы */
    readonly maxWait: number;
    /** Предел глубины для `'serial'` */
    readonly maxQueue: number;
    /** Тело подтверждения платформы; вычисляется лениво — читайте только при отказе от обработки */
    readonly busyResponse: TRunResult;
    /** Контекст приложения: логгер и метрики */
    readonly appContext: AppContext;
}

/**
 * Очередь запросов разговоров.
 *
 * Ядро вызывает {@link ITurnQueue.run} для каждого запроса с непустым ключом
 * разговорной сессии и передаёт задачу, которая выполняет сам запрос.
 * Реализация решает, ждать ли слот, отбросить запрос или отменить ожидающие.
 *
 * Для нескольких инстансов `latest` и `serial` деградируют до mutual exclusion
 * (если провайдер реализует блокировки): ожидающие задачи живут в процессе,
 * который их создал, — отменить задачу на другой реплике нельзя. Это допустимое
 * ограничение, его нужно документировать в реализации.
 *
 * @example
 * ```ts
 * class PassthroughQueue implements ITurnQueue {
 *     run(_context: ITurnQueueContext, task: TTurnTask): Promise<TRunResult> {
 *         return task(() => undefined);
 *     }
 *
 *     drain(): Promise<void> {
 *         return Promise.resolve();
 *     }
 * }
 * ```
 */
export interface ITurnQueue {
    /**
     * Выполняет задачу с учётом режима конкурентности.
     * @param context Параметры очереди для запроса
     * @param task Задача выполнения запроса
     * @returns Результат выполнения запроса
     */
    run(context: ITurnQueueContext, task: TTurnTask): Promise<TRunResult>;

    /** Дожидается завершения принятых запросов при `bot.close()`. */
    drain(): Promise<void>;

    /** Освобождает ресурсы провайдера при `bot.close()`. */
    destroy?(): void | Promise<void>;
}

/**
 * Внешние реализации координации для `bot.setCoordination`.
 *
 * `null` возвращает встроенную in-memory реализацию. Провайдеры задаются
 * до первого запроса: после первого запроса или начала `close()`
 * `bot.setCoordination()` бросает `Error`, чтобы не потерять задачи и соединения.
 * Провайдер, заменённый до первого запроса, ботом не уничтожается — освободите
 * его ресурсы сами.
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
 * ```
 */
export interface ICoordinationProviders {
    /** Дедупликация доставок; `null` — встроенная in-memory */
    deliveryDedup?: IDeliveryDedup | null;
    /** Очередь разговоров; `null` — встроенная in-memory */
    turnQueue?: ITurnQueue | null;
}
