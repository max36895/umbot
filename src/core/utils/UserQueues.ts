import { TurnQueueContext } from './TurnQueueContext';
import type { BotController } from '../../controller';
import type { IPlatformAdapter, TRunResult } from '../interfaces/IBot';
import type { ITurnQueue, ITurnQueueContext, TTurnTask } from '../interfaces/ICoordination';
import { EMetric } from '../interfaces/IAppContext';
import { escapeLogText } from './logText';
import { waitWithLimit } from './promise';

/**
 * Сколько запрос ждёт завершения предыдущего запроса того же разговора, мс
 * в режиме `'wait'`. Предел нужен, чтобы зависший обработчик не блокировал
 * разговор навсегда: после него запрос выполняется, не дожидаясь предыдущего.
 */
export const USER_QUEUE_MAX_WAIT = 10_000;

/**
 * Сколько запросов может ждать в очереди одного разговора в режиме `'serial'`.
 * Предел ограничивает память: каждый ожидающий запрос держит свою задачу.
 */
export const USER_QUEUE_MAX_DEPTH = 32;

/**
 * Сколько записей очередей копится до чистки свободных. Свободные записи не
 * удаляются сразу: удаление и новая вставка на каждый запрос дороже, чем редкая
 * пакетная чистка.
 */
const USER_QUEUE_SWEEP_SIZE = 1024;

/** Единственный заменяемый запрос, ожидающий выполнения в режиме latest. */
interface ILatestTurn {
    task: TTurnTask;
    context: ITurnQueueContext;
    promise: Promise<TRunResult>;
    resolve: (result: TRunResult | PromiseLike<TRunResult>) => void;
    reject: (error: unknown) => void;
}

/** Создаёт ожидание отдельно от задачи: отменённый turn не остаётся в цепочке. */
function createLatestTurn(task: TTurnTask, context: ITurnQueueContext): ILatestTurn {
    let resolve!: ILatestTurn['resolve'];
    let reject!: ILatestTurn['reject'];
    const promise = new Promise<TRunResult>((onResolve, onReject) => {
        resolve = onResolve;
        reject = onReject;
    });
    return { task, context, promise, resolve, reject };
}

/**
 * Состояние очереди запросов одного разговора (см. `UserQueues.run`).
 * Запись переиспользуется, пока разговор активен: без удаления и повторной
 * вставки в Map на каждый запрос.
 */
export interface IUserQueueEntry {
    /** Последний запрос разговора — его ждёт следующий запрос */
    run: Promise<unknown>;
    /**
     * Задача выполняющегося запроса; `null` — очередь свободна. Задача уникальна
     * для запроса и служит токеном владения: старый handler не освободит слот,
     * занятый более новым запросом. Быстрый путь хранит здесь контроллер:
     * освобождение — сброс владельца, без замыкания на запрос.
     */
    owner: TTurnTask | BotController | null;
    /** Общий счётчик ожидающих запросов serial-очереди; создаётся при первой постановке */
    waiters: { count: number } | null;
    /** Заменяемый ожидающий turn; отсутствует вне занятой latest-очереди. */
    latest?: ILatestTurn | undefined;
}

/**
 * Запуск обработки запроса встроенной очередью. Создаётся один раз при
 * создании очереди — на горячем пути нет замыкания на запрос.
 */
export type TQueueRunner = (
    botController: BotController,
    platformClass: IPlatformAdapter,
    appType: string,
    entry: IUserQueueEntry | null,
    sessionKey: string | null,
) => Promise<TRunResult>;

/** Уже выполненный промис — начальное значение `IUserQueueEntry.run`. */
const RESOLVED_QUEUE: Promise<unknown> = Promise.resolve();

/**
 * In-memory очередь разговоров: реализация {@link ITurnQueue} по умолчанию.
 *
 * Запросы одного ключа разговорной сессии (пользователь + чат) выполняются
 * по очереди. Без очереди два параллельных апдейта одного разговора (двойное
 * нажатие кнопки, повторная доставка, несколько соединений вебхука) читают
 * один и тот же userData, и изменения первого теряются.
 *
 * Режим и пределы приходят в {@link ITurnQueueContext} из ядра: очередью можно
 * заменить через `bot.setCoordination`, не меняя поведение режимов.
 *
 * Запись очереди освобождает задача через `release` (ядро вызывает его в
 * `finally` запроса) — без `.finally` у промиса и без удаления из Map на каждый
 * запрос; свободные записи удаляются пакетно — {@link UserQueues.sweep}.
 *
 * Горячий путь (очередь свободна) не зависит от режима: одна проверка `owner`,
 * запуск без ожидания. Логика режимов выполняется только когда разговор занят.
 *
 * Внутренний класс ядра: вызывается из конвейера запроса `Bot`.
 * @internal
 */
export class UserQueues implements ITurnQueue {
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
     * Последняя платформа и её карта очередей: у бота обычно одна платформа,
     * и второй `Map.get` на каждый запрос не нужен. Ссылка валидна, пока жива
     * карта: sweep удаляет записи, но не сами карты платформ.
     */
    #lastPlatform = '';
    #lastPlatformQueues: Map<string, IUserQueueEntry> | null = null;

    /** Запуск обработки запроса; `null` — очередь создана без раннера. */
    readonly #runner: TQueueRunner | null;

    /**
     * @param runner Запуск обработки запроса (создаётся один раз ядром)
     */
    constructor(runner: TQueueRunner | null = null) {
        this.#runner = runner;
    }

    /**
     * Карта очередей платформы с кэшем последней платформы.
     * @param platform Тип платформы
     * @returns Карта очередей разговоров платформы
     */
    #queuesFor(platform: string): Map<string, IUserQueueEntry> {
        if (platform === this.#lastPlatform && this.#lastPlatformQueues !== null) {
            return this.#lastPlatformQueues;
        }
        let queues = this.#queues.get(platform);
        if (queues === undefined) {
            queues = new Map();
            this.#queues.set(platform, queues);
        }
        this.#lastPlatform = platform;
        this.#lastPlatformQueues = queues;
        return queues;
    }

    /**
     * Выполняет задачу после завершения предыдущей задачи того же разговора.
     * Не `async`: промис задачи возвращается напрямую, без лишнего async-кадра
     * на пути запроса.
     *
     * @param context Параметры очереди для запроса
     * @param task Задача выполнения запроса
     * @returns Промис ответа платформы
     */
    run(context: ITurnQueueContext, task: TTurnTask): Promise<TRunResult> {
        const { platform, sessionKey } = context;
        // Запрос без ключа ядро обычно не ставит в очередь; защита для прямых вызовов.
        if (sessionKey === '') {
            return task(() => undefined);
        }
        const queues = this.#queuesFor(platform);
        const entry = queues.get(sessionKey);
        if (entry === undefined) {
            if (this.#size >= this.#sweepAt) {
                this.sweep();
            }
            const fresh: IUserQueueEntry = {
                run: RESOLVED_QUEUE,
                owner: task,
                waiters: null,
            };
            queues.set(sessionKey, fresh);
            this.#size++;
            return this.#begin(context, fresh, task);
        }
        if (entry.owner === null) {
            return this.#begin(context, entry, task);
        }
        // Разговор занят: работает логика выбранного режима.
        return this.#enqueue(context, entry, task);
    }

    /**
     * Горячий путь встроенной очереди: свободный разговор запускается напрямую,
     * без контекста и замыканий на запрос. Владение записью снимает ядро
     * сбросом `owner` в `finally` запроса.
     *
     * Занятый разговор возвращает `null`: ядро строит контекст и идёт общим
     * путём `run()` с ожиданием, поэтому семантика режимов не меняется.
     *
     * @param botController Контроллер запроса
     * @param platformClass Адаптер платформы
     * @param appType Тип платформы
     * @param sessionKey Ключ разговорной сессии; пустой — запрос без очереди
     * @returns Промис ответа либо `null`, если разговор занят
     */
    runDirect(
        botController: BotController,
        platformClass: IPlatformAdapter,
        appType: string,
        sessionKey: string | null,
    ): Promise<TRunResult> | null {
        const runner = this.#runner;
        if (runner === null) {
            return null;
        }
        if (sessionKey === null || sessionKey === '') {
            return runner(botController, platformClass, appType, null, sessionKey);
        }
        const queues = this.#queuesFor(appType);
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
            return this.#beginClassic(
                botController,
                platformClass,
                appType,
                fresh,
                sessionKey,
                runner,
            );
        }
        if (entry.owner === null) {
            entry.owner = botController;
            return this.#beginClassic(
                botController,
                platformClass,
                appType,
                entry,
                sessionKey,
                runner,
            );
        }
        // Разговор занят: ядро построит контекст и пойдёт общим путём run().
        return null;
    }

    /** Запуск свободного разговора: промис сразу становится хвостом записи. */
    #beginClassic(
        botController: BotController,
        platformClass: IPlatformAdapter,
        appType: string,
        entry: IUserQueueEntry,
        sessionKey: string,
        runner: TQueueRunner,
    ): Promise<TRunResult> {
        const run = runner(botController, platformClass, appType, entry, sessionKey);
        entry.run = run;
        return run;
    }

    /**
     * Удаляет свободные записи очередей разговоров. Вызывается, когда записей
     * накопилось {@link #sweepAt}: память ограничена, а удаление идёт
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
     * Постановка задачи в занятый разговор: выбор режима `turnConcurrency.mode`.
     * @param context Параметры очереди для запроса
     * @param entry Текущая запись очереди разговора (занята)
     * @param task Задача выполнения запроса
     * @returns Промис ответа платформы
     */
    #enqueue(
        context: ITurnQueueContext,
        entry: IUserQueueEntry,
        task: TTurnTask,
    ): Promise<TRunResult> {
        if (context.mode === 'drop') {
            return this.#busy(context, 'drop');
        }
        if (context.mode === 'serial') {
            const waiters = (entry.waiters ??= { count: 0 });
            if (waiters.count >= context.maxQueue) {
                return this.#busy(context, 'serial');
            }
            waiters.count++;
            const ownEntry: IUserQueueEntry = {
                run: RESOLVED_QUEUE,
                owner: task,
                waiters,
            };
            this.#queuesFor(context.platform).set(context.sessionKey, ownEntry);
            // Ошибка предыдущего запроса не прерывает строгую очередь.
            const previous = entry.run;
            const started = previous
                .then(
                    () => undefined,
                    () => undefined,
                )
                .then(() => {
                    waiters.count--;
                    return this.#begin(context, ownEntry, task);
                });
            ownEntry.run = started;
            return started;
        }
        if (context.mode === 'latest') {
            const turn = createLatestTurn(task, context);
            if (entry.latest !== undefined) {
                const cancelled = entry.latest;
                entry.latest = turn;
                // Владелец — новая задача: release выполняющегося handler'а
                // не должен освободить слот, занятый более свежим запросом.
                entry.owner = task;
                try {
                    cancelled.resolve(this.#busy(cancelled.context, 'latest'));
                } catch (error) {
                    cancelled.reject(error);
                }
                return turn.promise;
            }
            // Хвост ждёт выполняющийся handler, а ожидающий turn заменяется на месте.
            // Отменённые задачи освобождаются, не дожидаясь handler'а.
            const ownEntry: IUserQueueEntry = {
                run: RESOLVED_QUEUE,
                owner: task,
                waiters: null,
                latest: turn,
            };
            this.#queuesFor(context.platform).set(context.sessionKey, ownEntry);
            ownEntry.run = this.#startLatest(entry.run, ownEntry);
            return turn.promise;
        }
        // Режим 'wait': ждём предыдущий до предела, затем выполняем параллельно.
        const ownEntry: IUserQueueEntry = {
            run: RESOLVED_QUEUE,
            owner: task,
            waiters: null,
        };
        this.#queuesFor(context.platform).set(context.sessionKey, ownEntry);
        const previous = entry.run;
        const waitStart = context.appContext.usedMetric ? Date.now() : 0;

        const started = waitWithLimit(previous, context.maxWait).then(() => {
            if (waitStart) {
                context.appContext.logMetric(EMetric.QUEUE_WAIT, Date.now() - waitStart, {
                    platform: context.platform,
                });
            }
            return this.#begin(context, ownEntry, task);
        });
        ownEntry.run = started;
        return started;
    }

    /** Запускает актуальный turn после handler'а; хвост остаётся пригодным для drain(). */
    async #startLatest(previous: Promise<unknown>, entry: IUserQueueEntry): Promise<void> {
        try {
            await previous;
        } catch {
            // Ошибка предыдущего handler'а не блокирует следующий turn.
        }
        const turn = entry.latest;
        if (!turn) {
            return;
        }
        entry.latest = undefined;
        try {
            turn.resolve(await this.#begin(turn.context, entry, turn.task));
        } catch (error) {
            turn.reject(error);
        }
    }

    /**
     * Запуск задачи свободного разговора: промис задачи сразу становится
     * значением записи — следующая задача разговора ждёт именно его.
     * @param context Параметры очереди для запроса
     * @param entry Запись очереди разговора
     * @param task Задача выполнения запроса
     * @returns Промис ответа платформы
     */
    #begin(
        context: ITurnQueueContext,
        entry: IUserQueueEntry,
        task: TTurnTask,
    ): Promise<TRunResult> {
        entry.owner = task;
        const run = task(() => {
            if (entry.owner === task) {
                entry.owner = null;
            }
        });
        entry.run = run;
        return run;
    }

    /**
     * Ответ необработанного запроса: пустое подтверждение платформе, метрика и
     * предупреждение в лог. Обработчик не выполняется — ответ должен остаться
     * валидным для платформы.
     * @param context Параметры очереди для запроса
     * @param reason Режим, по которому запрос не обработан
     * @returns Тело подтверждения платформы
     */
    #busy(context: ITurnQueueContext, reason: 'drop' | 'serial' | 'latest'): Promise<TRunResult> {
        const diagnostics = context.appContext.diagnostics;
        if (diagnostics) {
            const host =
                (context instanceof TurnQueueContext ? context.diagnosticHost : undefined) ??
                diagnostics.current ??
                diagnostics.create(context.platform, 'queue');
            host.outcome = 'dropped';
            diagnostics.emit(host, 'queue.dropped', { reason }, true);
        }
        context.appContext.logWarn(
            `Bot: запрос разговора "${escapeLogText(context.sessionKey) || 'отменён'}" не обработан: разговор занят ` +
                `(turnConcurrency: ${reason}). Ответ платформе — пустое подтверждение.`,
            { platform: context.platform, sessionKey: context.sessionKey },
        );
        if (context.appContext.usedMetric) {
            context.appContext.logMetric(EMetric.QUEUE_DROPPED, 1, {
                platform: context.platform,
                reason,
            });
        }
        return Promise.resolve(context.busyResponse);
    }
}
