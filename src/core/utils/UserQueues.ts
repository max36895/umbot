import type { AppContext } from '../AppContext';
import type { BotController } from '../../controller';
import type { IPlatformAdapter, TRunResult } from '../interfaces/IBot';
import { EMetric } from '../interfaces/IAppContext';
import { waitWithLimit } from './promise';

/**
 * Сколько запрос ждёт завершения предыдущего запроса того же разговора, мс
 * (режим `'wait'` — см. `ITurnConcurrency.maxWait`).
 * Предел нужен, чтобы зависший обработчик не блокировал разговор навсегда:
 * после него запрос выполняется, не дожидаясь предыдущего.
 */
const USER_QUEUE_MAX_WAIT = 10_000;

/**
 * Сколько запросов может ждать в очереди одного разговора в режиме `'serial'`
 * (см. `ITurnConcurrency.maxQueue`). Предел ограничивает память: каждый ожидающий
 * запрос держит свой контроллер.
 */
const USER_QUEUE_MAX_DEPTH = 32;

/**
 * Сколько записей очередей копится до чистки свободных. Свободные записи не
 * удаляются сразу: удаление и новая вставка на каждый запрос дороже, чем редкая
 * пакетная чистка.
 */
const USER_QUEUE_SWEEP_SIZE = 1024;

/** Единственный заменяемый запрос, ожидающий выполнения в режиме latest. */
interface ILatestTurn {
    controller: BotController;
    adapter: IPlatformAdapter;
    promise: Promise<TRunResult>;
    resolve: (result: TRunResult | PromiseLike<TRunResult>) => void;
    reject: (error: unknown) => void;
}

/** Создаёт ожидание отдельно от контроллера: отменённый turn не остаётся в цепочке. */
function createLatestTurn(controller: BotController, adapter: IPlatformAdapter): ILatestTurn {
    let resolve!: ILatestTurn['resolve'];
    let reject!: ILatestTurn['reject'];
    const promise = new Promise<TRunResult>((onResolve, onReject) => {
        resolve = onResolve;
        reject = onReject;
    });
    return { controller, adapter, promise, resolve, reject };
}

/**
 * Состояние очереди запросов одного разговора (см. `UserQueues.run`).
 * Запись переиспользуется, пока разговор активен: без удаления и повторной
 * вставки в Map на каждый запрос.
 */
export interface IUserQueueEntry {
    /** Последний запрос разговора — его ждёт следующий запрос */
    run: Promise<unknown>;
    /** Контроллер выполняющегося запроса; `null` — очередь свободна */
    owner: object | null;
    /** Общий счётчик ожидающих запросов serial-очереди; создаётся при первой постановке */
    waiters: { count: number } | null;
    /** Заменяемый ожидающий turn; отсутствует вне занятой latest-очереди. */
    latest?: ILatestTurn | undefined;
}

/** Уже выполненный промис — начальное значение `IUserQueueEntry.run`. */
const RESOLVED_QUEUE: Promise<unknown> = Promise.resolve();

/**
 * Запуск обработки запроса. Создаётся один раз при создании `UserQueues`
 * (в `Bot` это `#runApp`) — не на каждый запрос.
 *
 * Контроллер типизирован базовым `BotController`, без дженериков `Bot`: иначе
 * `#userQueues` делал бы `Bot<TUserData, TPlatformState>` несовместимым с
 * `Bot<IUserData, IPlatformData>` (дженерик в контравариантной позиции раннера),
 * и `plugin(bot)` переставал бы компилироваться. Класс оперирует только ключом
 * сессии, поэтому конкретная параметризация контроллера ему безразлична.
 */
export type TQueueRunner = (
    botController: BotController,
    platformClass: IPlatformAdapter,
    appType: string,
    queueEntry: IUserQueueEntry | null,
    /** Ключ разговорной сессии: память/БД ключуются тем же ключом, что и очередь */
    sessionKey: string | null,
) => Promise<TRunResult>;

/**
 * Очереди запросов разговоров: запросы одного ключа разговорной сессии
 * (пользователь + чат) выполняются по очереди. Без очереди два параллельных
 * апдейта одного разговора (двойное нажатие кнопки, повторная доставка,
 * несколько соединений вебхука) читают один и тот же userData, и изменения
 * первого теряются. Очередь живёт в памяти процесса: при нескольких репликах
 * нужна маршрутизация разговора на одну реплику.
 *
 * Режим конкурентности задаётся `turnConcurrency.mode` (см. `ITurnConcurrency`):
 * `'wait'` — ждать до предела и затем выполнять параллельно (по умолчанию),
 * `'serial'` — строгая очередь, `'drop'` — не обрабатывать, пока занято,
 * `'latest'` — выполнять только самый свежий запрос. Режимы применяются к
 * чат-платформам; голосовые с ограниченным сроком ответа ждут не дольше
 * половины оставшегося времени в любом режиме.
 *
 * Запись очереди освобождает сама обработка запроса (`runner` получает `entry`
 * и сбрасывает `entry.owner` в своём finally — без `.finally` у промиса и без
 * удаления из Map на каждый запрос); свободные записи удаляются пакетно —
 * {@link UserQueues["sweep"]}.
 *
 * Горячий путь (очередь свободна) не зависит от режима: одна проверка `owner`,
 * запуск без ожидания. Логика режимов выполняется только когда разговор занят.
 *
 * Внутренний класс ядра: вызывается из конвейера запроса `Bot`.
 * @internal
 */
export class UserQueues {
    readonly #runner: TQueueRunner;
    readonly #appContext: AppContext;

    /**
     * Очереди запросов разговоров: платформа → ключ сессии → состояние очереди.
     *
     * Две карты вместо ключа `платформа:ключ`: поиск по свежесклеенной строке
     * длиннее 12 символов в V8 в разы дороже (строка сначала «сплющивается»).
     */
    readonly #queues = new Map<string, Map<string, IUserQueueEntry>>();

    /** Число записей во всех очередях (для чистки свободных записей). */
    #size = 0;

    /**
     * Размер, при котором запустится следующая чистка. После чистки — не меньше
     * удвоенного числа оставшихся записей: при тысячах одновременных запросов
     * освобождать нечего, и чистка на каждого нового пользователя дала бы O(n²).
     */
    #sweepAt = USER_QUEUE_SWEEP_SIZE;

    /**
     * @param runner Запуск обработки запроса (см. `TQueueRunner`)
     * @param appContext Контекст приложения: конфигурация `turnConcurrency` и логгер метрик
     */
    constructor(runner: TQueueRunner, appContext: AppContext) {
        this.#runner = runner;
        this.#appContext = appContext;
    }

    /**
     * Выполняет запрос после завершения предыдущего запроса того же разговора.
     * Не `async`: промис обработки возвращается напрямую, без лишнего async-кадра
     * на пути запроса.
     *
     * @param botController Контроллер запроса
     * @param platformClass Адаптер платформы
     * @param appType Тип платформы
     * @param sessionKey Ключ разговорной сессии (`Bot.#getSessionKey`); `null`/пустой —
     *   запрос без идентификации выполняется без очереди
     * @returns Промис ответа платформы
     */
    run(
        botController: BotController,
        platformClass: IPlatformAdapter,
        appType: string,
        sessionKey: string | null,
    ): Promise<TRunResult> {
        if (sessionKey === null || sessionKey === '') {
            return this.#runner(botController, platformClass, appType, null, sessionKey);
        }
        let queues = this.#queues.get(appType);
        if (queues === undefined) {
            queues = new Map();
            this.#queues.set(appType, queues);
        }
        const entry = queues.get(sessionKey);
        if (entry === undefined) {
            if (this.#size >= this.#sweepAt) {
                this.sweep();
            }
            const fresh: IUserQueueEntry = {
                run: RESOLVED_QUEUE,
                owner: botController,
                waiters: null,
            };
            queues.set(sessionKey, fresh);
            this.#size++;
            return this.#begin(botController, platformClass, appType, fresh, sessionKey);
        }
        if (entry.owner === null) {
            entry.owner = botController;
            return this.#begin(botController, platformClass, appType, entry, sessionKey);
        }
        // Разговор занят: работает логика выбранного режима.
        return this.#enqueue(botController, platformClass, appType, entry, sessionKey);
    }

    /**
     * Удаляет свободные записи очередей разговоров. Вызывается, когда записей
     * накопилось {@link sweepAt}: память ограничена, а удаление идёт
     * пакетом, а не на каждом запросе.
     */
    sweep(): void {
        let size = 0;
        for (const queues of this.#queues.values()) {
            for (const [key, entry] of queues) {
                if (entry.owner === null) {
                    queues.delete(key);
                }
            }
            size += queues.size;
        }
        this.#size = size;
        this.#sweepAt = Math.max(USER_QUEUE_SWEEP_SIZE, size * 2);
    }

    /** Дожидается хвостов принятых очередей после остановки внешнего входа. */
    async drain(): Promise<void> {
        const pending: Promise<unknown>[] = [];
        for (const queues of this.#queues.values()) {
            for (const entry of queues.values()) {
                pending.push(entry.run);
            }
        }
        await Promise.allSettled(pending);
    }

    /**
     * Постановка запроса в занятый разговор: выбор режима `turnConcurrency.mode`.
     * @param botController Контроллер запроса
     * @param platformClass Адаптер платформы
     * @param appType Тип платформы
     * @param entry Текущая запись очереди разговора (занята)
     * @param sessionKey Ключ разговорной сессии
     * @returns Промис ответа платформы
     */
    #enqueue(
        botController: BotController,
        platformClass: IPlatformAdapter,
        appType: string,
        entry: IUserQueueEntry,
        sessionKey: string,
    ): Promise<TRunResult> {
        const mode = this.#appContext.appConfig.turnConcurrency?.mode ?? 'wait';
        // Голосовая платформа с жёстким сроком ответа: строгие режимы всё равно не успеют вернуть ответ после ожидания — используем логику 'wait'.
        const isVoiceLimited = platformClass.getResponseTimeout?.() != null;
        if (mode === 'drop' && !isVoiceLimited) {
            return this.#busy(platformClass, appType, sessionKey, 'drop');
        }
        if (mode === 'serial' && !isVoiceLimited) {
            const maxQueue =
                this.#appContext.appConfig.turnConcurrency?.maxQueue ?? USER_QUEUE_MAX_DEPTH;
            const waiters = (entry.waiters ??= { count: 0 });
            if (waiters.count >= maxQueue) {
                return this.#busy(platformClass, appType, sessionKey, 'serial');
            }
            waiters.count++;
            const ownEntry: IUserQueueEntry = {
                run: RESOLVED_QUEUE,
                owner: botController,
                waiters,
            };
            this.#queues.get(appType)!.set(sessionKey, ownEntry);
            // Ошибка предыдущего запроса не прерывает строгую очередь.
            const previous = entry.run;
            const started = previous
                .then(
                    () => undefined,
                    () => undefined,
                )
                .then(() => {
                    waiters.count--;
                    return this.#begin(botController, platformClass, appType, ownEntry, sessionKey);
                });
            ownEntry.run = started;
            return started;
        }
        if (mode === 'latest' && !isVoiceLimited) {
            const turn = createLatestTurn(botController, platformClass);
            if (entry.latest !== undefined) {
                const cancelled = entry.latest;
                entry.latest = turn;
                entry.owner = botController;
                try {
                    cancelled.resolve(this.#busy(cancelled.adapter, appType, sessionKey, 'latest'));
                } catch (error) {
                    cancelled.reject(error);
                }
                return turn.promise;
            }
            // Хвост ждёт выполняющийся handler, а ожидающий turn заменяется на месте.
            // Отменённые контроллеры освобождаются, не дожидаясь handler'а.
            const ownEntry: IUserQueueEntry = {
                run: RESOLVED_QUEUE,
                owner: botController,
                waiters: null,
                latest: turn,
            };
            this.#queues.get(appType)!.set(sessionKey, ownEntry);
            ownEntry.run = this.#startLatest(entry.run, ownEntry, appType, sessionKey);
            return turn.promise;
        }
        // Режим 'wait' (и голосовые платформы в строгих режимах): ждём предыдущий
        // до предела, затем выполняем параллельно.
        const ownEntry: IUserQueueEntry = {
            run: RESOLVED_QUEUE,
            owner: botController,
            waiters: null,
        };
        this.#queues.get(appType)!.set(sessionKey, ownEntry);
        const previous = entry.run;
        const maxWait = this.#getWait(platformClass, botController);
        const waitStart = this.#appContext.usedMetric ? Date.now() : 0;

        const started = waitWithLimit(previous, maxWait).then(() => {
            if (waitStart) {
                this.#appContext.logMetric(EMetric.QUEUE_WAIT, Date.now() - waitStart, {
                    platform: appType,
                });
            }
            return this.#begin(botController, platformClass, appType, ownEntry, sessionKey);
        });
        ownEntry.run = started;
        return started;
    }

    /** Запускает актуальный turn после handler'а; хвост остаётся пригодным для drain(). */
    async #startLatest(
        previous: Promise<unknown>,
        entry: IUserQueueEntry,
        appType: string,
        sessionKey: string,
    ): Promise<void> {
        try {
            await previous;
        } catch {
            // Ошибка предыдущего handler'а не блокирует следующий turn.
        }
        const turn = entry.latest!;
        entry.latest = undefined;
        try {
            turn.resolve(
                await this.#begin(turn.controller, turn.adapter, appType, entry, sessionKey),
            );
        } catch (error) {
            turn.reject(error);
        }
    }

    /**
     * Запуск обработки свободного разговора: промис обработки сразу становится
     * значением записи — следующий запрос разговора ждёт именно его.
     * @param botController Контроллер запроса
     * @param platformClass Адаптер платформы
     * @param appType Тип платформы
     * @param entry Запись очереди разговора
     * @param sessionKey Ключ разговорной сессии — уходит в раннер вместе с записью
     * @returns Промис ответа платформы
     */
    #begin(
        botController: BotController,
        platformClass: IPlatformAdapter,
        appType: string,
        entry: IUserQueueEntry,
        sessionKey: string,
    ): Promise<TRunResult> {
        const run = this.#runner(botController, platformClass, appType, entry, sessionKey);
        entry.run = run;
        return run;
    }

    /**
     * Ответ необработанного запроса: пустое подтверждение платформе, метрика и
     * предупреждение в лог. Обработчик не выполняется — ответ должен остаться
     * валидным для платформы.
     * @param platformClass Адаптер платформы (тело подтверждения — `getBusyResponse`)
     * @param appType Тип платформы
     * @param sessionKey Ключ разговорной сессии (пустой для отменённых `'latest'` —
     *   ключ живёт в контексте уже сделанной записи лога)
     * @param reason Режим, по которому запрос не обработан
     * @returns Тело подтверждения платформы
     */
    #busy(
        platformClass: IPlatformAdapter,
        appType: string,
        sessionKey: string,
        reason: 'drop' | 'serial' | 'latest',
    ): Promise<TRunResult> {
        this.#appContext.logWarn(
            `Bot: запрос разговора "${sessionKey || 'отменён'}" не обработан: разговор занят ` +
                `(turnConcurrency: ${reason}). Ответ платформе — пустое подтверждение.`,
            { platform: appType, sessionKey },
        );
        if (this.#appContext.usedMetric) {
            this.#appContext.logMetric(EMetric.QUEUE_DROPPED, 1, {
                platform: appType,
                reason,
            });
        }
        return Promise.resolve(platformClass.getBusyResponse?.() ?? 'ok');
    }

    /**
     * Сколько запрос ждёт предыдущий запрос того же разговора (режим `'wait'`).
     *
     * Без срока ответа у платформы — `turnConcurrency.maxWait`. Если платформа ждёт ответ
     * ограниченное время (`getResponseTimeout`, голосовые платформы), на ожидание уходит
     * не больше половины оставшегося времени: вторая половина остаётся на сам запрос.
     *
     * @param adapter Адаптер платформы запроса
     * @param controller Контроллер запроса (время начала обработки)
     * @returns Предел ожидания, мс; `0` — не ждать
     */
    #getWait(adapter: IPlatformAdapter, controller: BotController): number {
        const configured =
            this.#appContext.appConfig.turnConcurrency?.maxWait ?? USER_QUEUE_MAX_WAIT;
        const timeout = adapter.getResponseTimeout?.() ?? null;
        if (timeout === null) {
            return configured;
        }
        const remaining = timeout - adapter.getProcessingTime(controller);
        return Math.max(0, Math.min(configured, remaining / 2));
    }
}
