/**
 * Внутренний реестр хуков вокруг turn.
 *
 * Хранит подписки в порядке регистрации и вызывает стадии последовательно:
 * синхронный хук не создаёт промис, асинхронный дожидается завершения перед
 * следующим. Ошибка одного хука логируется и не прерывает остальные.
 *
 * @internal
 */
import type { AppContext } from '../AppContext';
import type {
    IAfterHandlerContext,
    ITurnHooks,
    TTurnHookContext,
    TTurnOutcome,
    TTurnStage,
} from '../interfaces/ITurnHooks';
import type { BotController } from '../../controller';
import { isPromise } from '../../utils/isPromise';

/** Хранит исходное исключение только во время выполнения обработчика с хуками. */
const handlerFailures = new WeakMap<BotController, { error: unknown } | null>();

/**
 * Передаёт хукам исключение, для которого контроллер формирует ответ.
 * @param controller Контроллер текущего запроса
 * @param error Исходное исключение
 * @internal
 */
export function recordTurnHandlerError(controller: BotController, error: unknown): void {
    if (handlerFailures.has(controller)) {
        handlerFailures.set(controller, { error });
    }
}

/**
 * Снимок реестра на входе turn: состав хуков и счётчики стадий не меняются,
 * пока turn выполняется. Подписка/отписка во время обработки действует только
 * на следующие turn; уже начатый turn завершает стадии прежним составом.
 *
 * @internal
 */
interface ITurnHooksState {
    /** Подписки в порядке регистрации. */
    readonly hooks: readonly ITurnHooks[];
    /** Сколько подписок имеют каждую стадию. */
    readonly stages: Readonly<Record<TTurnStage, number>>;
    /** Сколько обработчиков стадий зарегистрировано всего. */
    readonly handlers: number;
}

/**
 * Реестр подписок на стадии turn.
 *
 * @internal
 */
export class TurnHooks {
    // Счётчик подписок: повторный add того же объекта не дублирует вызовы хука,
    // но его отписка не должна снимать чужую (или вторую) подписку.
    readonly #hooks = new Map<ITurnHooks, number>();
    /**
     * Иммутабельное состояние для чтения горячим путём. Пересобирается только
     * при регистрации/отписке, поэтому снимок turn — это одна ссылка, а не
     * копия массива подписок на каждый запрос.
     */
    #state: ITurnHooksState = {
        hooks: [],
        stages: { beforeTurn: 0, afterHandler: 0, afterResponse: 0, afterSave: 0 },
        handlers: 0,
    };
    readonly #appContext: AppContext;

    /**
     * @param appContext Контекст приложения для логирования ошибок хуков
     */
    constructor(appContext: AppContext) {
        this.#appContext = appContext;
    }

    /** Сколько наборов хуков зарегистрировано. */
    get size(): number {
        return this.#hooks.size;
    }

    /** Есть ли хотя бы один обработчик любой стадии. */
    get hasHandlers(): boolean {
        return this.#state.handlers > 0;
    }

    /**
     * Текущее состояние реестра. Вызывающий сохраняет ссылку и работает с ней
     * весь turn: последующие регистрации и отписки её не меняют.
     * @returns Иммутабельный снимок подписок и счётчиков стадий
     */
    snapshot(): ITurnHooksState {
        return this.#state;
    }

    /**
     * Добавляет набор хуков. Повторная регистрация того же объекта ничего
     * не меняет: наборы в реестре уникальны.
     * @param hooks Стадии, которые нужно вызывать
     * @returns Идемпотентная отписка
     */
    add(hooks: ITurnHooks): () => void {
        const count = this.#hooks.get(hooks) ?? 0;
        this.#hooks.set(hooks, count + 1);
        if (count === 0) {
            this.#rebuild();
        }
        let removed = false;
        return () => {
            if (removed) {
                return;
            }
            removed = true;
            const current = this.#hooks.get(hooks) ?? 0;
            if (current <= 1) {
                if (this.#hooks.delete(hooks)) {
                    this.#rebuild();
                }
            } else {
                this.#hooks.set(hooks, current - 1);
            }
        };
    }

    /** Удаляет все подписки. */
    clear(): void {
        this.#hooks.clear();
        this.#rebuild();
    }

    /**
     * Вызывает одну стадию у всех подписок.
     *
     * Возвращает промис только если какой-то хук вернул промис; в этом случае
     * следующие хуки вызываются после его завершения.
     *
     * @param context Контекст стадии
     * @param hooks Снимок подписок на входе turn
     * @returns Промис, если хотя бы один хук асинхронный
     */
    run(context: TTurnHookContext, hooks: readonly ITurnHooks[]): void | Promise<void> {
        // Массив снимка не меняется во время обхода: состав подписок фиксирован
        // на входе turn, поэтому итератор безопасен и не требует копии.
        const iterator = hooks.values();
        const step = (): void | Promise<void> => {
            for (;;) {
                const next = iterator.next();
                if (next.done) {
                    return;
                }
                const hook = next.value;
                let result: void | Promise<void> = undefined;
                try {
                    switch (context.stage) {
                        case 'beforeTurn':
                            result = hook.beforeTurn?.(context);
                            break;
                        case 'afterHandler':
                            result = hook.afterHandler?.(context);
                            break;
                        case 'afterResponse':
                            result = hook.afterResponse?.(context);
                            break;
                        case 'afterSave':
                            result = hook.afterSave?.(context);
                            break;
                    }
                } catch (error) {
                    this.#report(context.stage, error);
                    continue;
                }
                if (isPromise(result)) {
                    // Тип guard сужает до Promise<unknown>; контракт хука — Promise<void>.
                    return (result as Promise<void>).then(step, (error: unknown) => {
                        this.#report(context.stage, error);
                        return step();
                    });
                }
            }
        };
        return step();
    }

    /**
     * Пересобирает иммутабельный снимок после изменения реестра.
     * Вызывается только при регистрации/отписке — горячий путь turn сюда не ходит.
     */
    #rebuild(): void {
        let beforeTurn = 0;
        let afterHandler = 0;
        let afterResponse = 0;
        let afterSave = 0;
        for (const hooks of this.#hooks.keys()) {
            if (hooks.beforeTurn) {
                beforeTurn++;
            }
            if (hooks.afterHandler) {
                afterHandler++;
            }
            if (hooks.afterResponse) {
                afterResponse++;
            }
            if (hooks.afterSave) {
                afterSave++;
            }
        }
        this.#state = {
            hooks: [...this.#hooks.keys()],
            stages: { beforeTurn, afterHandler, afterResponse, afterSave },
            handlers: beforeTurn + afterHandler + afterResponse + afterSave,
        };
    }

    /**
     * Логирует ошибку хука, не позволяя ей повлиять на запрос.
     * @param stage Стадия turn
     * @param error Исключение хука
     */
    #report(stage: TTurnStage, error: unknown): void {
        try {
            this.#appContext.logError(`Bot: хук стадии "${stage}" завершился ошибкой.`, { error });
        } catch {
            // Сбой логгера не должен менять результат запроса.
        }
    }
}

/**
 * Хуки одного запроса: хранит контроллер, итог и время старта, чтобы горячий
 * метод не собирал контексты и не проверял стадии вручную.
 *
 * Создаётся только когда хуки зарегистрированы; без подписок его нет вовсе.
 *
 * @internal
 */
export class TurnHookRun {
    readonly #hooks: TurnHooks;
    /** Состав подписок и счётчики стадий, зафиксированные на входе turn. */
    readonly #state: ITurnHooksState;
    readonly #base: Pick<IAfterHandlerContext, 'controller' | 'platform' | 'conversationKey'>;
    readonly #startedAt: number;
    #outcome: TTurnOutcome = 'ok';
    #error: unknown = undefined;

    /**
     * @param hooks Реестр подписок
     * @param controller Контроллер запроса
     * @param platform Имя платформы
     * @param conversationKey Ключ разговорной сессии
     * @param startedAt Момент старта turn (`performance.now()`)
     */
    constructor(
        hooks: TurnHooks,
        controller: BotController,
        platform: string,
        conversationKey: string | null,
        startedAt: number,
    ) {
        this.#hooks = hooks;
        this.#state = hooks.snapshot();
        this.#base = { controller, platform, conversationKey };
        this.#startedAt = startedAt;
    }

    /**
     * Стадия `beforeTurn`.
     * @returns Промис, если есть асинхронный хук
     */
    beforeTurn(): Promise<void> | null {
        if (this.#state.stages.beforeTurn === 0) {
            return null;
        }
        return this.#run({
            ...this.#base,
            stage: 'beforeTurn',
            durationMs: this.#duration(),
        });
    }

    /** Начинает наблюдение за ошибками, которые обработает сам контроллер. */
    startHandler(): void {
        handlerFailures.set(this.#base.controller, null);
    }

    /**
     * Стадия `afterHandler`.
     * @param skipped `true`, если middleware не передал управление handler'у
     * @returns Промис, если есть асинхронный хук
     */
    afterHandler(skipped: boolean): Promise<void> | null {
        const failure = handlerFailures.get(this.#base.controller);
        if (failure) {
            return this.failed(false, failure.error);
        }
        handlerFailures.delete(this.#base.controller);
        this.#outcome = skipped ? 'skipped' : 'ok';
        if (this.#state.stages.afterHandler === 0) {
            return null;
        }
        return this.#run({
            ...this.#base,
            stage: 'afterHandler',
            durationMs: this.#duration(),
            outcome: this.#outcome,
            error: undefined,
        });
    }

    /**
     * Стадия `afterResponse` после успешного формирования ответа.
     * @param content Ответ адаптера
     * @returns Промис, если есть асинхронный хук
     */
    afterResponse(content: string | object): Promise<void> | null {
        if (this.#state.stages.afterResponse === 0) {
            return null;
        }
        return this.#run({
            ...this.#base,
            stage: 'afterResponse',
            durationMs: this.#duration(),
            content,
            outcome: 'ok',
            error: undefined,
        });
    }

    /**
     * Ошибка turn: вызывает `afterHandler` до формирования ответа или
     * `afterResponse`, если ответ уже формировался.
     * @param afterHandlerDone Стадия `afterHandler` уже завершилась
     * @param error Исключение turn
     * @returns Промис, если есть асинхронный хук
     */
    failed(afterHandlerDone: boolean, error: unknown): Promise<void> | null {
        handlerFailures.delete(this.#base.controller);
        this.#outcome = 'error';
        this.#error = error;
        if (afterHandlerDone) {
            if (this.#state.stages.afterResponse === 0) {
                return null;
            }
            return this.#run({
                ...this.#base,
                stage: 'afterResponse',
                durationMs: this.#duration(),
                content: null,
                outcome: 'error',
                error,
            });
        }
        if (this.#state.stages.afterHandler === 0) {
            return null;
        }
        return this.#run({
            ...this.#base,
            stage: 'afterHandler',
            durationMs: this.#duration(),
            outcome: 'error',
            error,
        });
    }

    /**
     * Запоминает ошибку сохранения: `afterSave` получит `outcome: 'error'`.
     * @param error Исключение сохранения
     */
    saveFailed(error: unknown): void {
        this.#outcome = 'error';
        this.#error = error;
    }

    /**
     * Стадия `afterSave`.
     * @returns Промис, если есть асинхронный хук
     */
    saved(): Promise<void> | null {
        if (this.#state.stages.afterSave === 0) {
            return null;
        }
        return this.#run({
            ...this.#base,
            stage: 'afterSave',
            durationMs: this.#duration(),
            outcome: this.#outcome,
            error: this.#error,
        });
    }

    /** Время от старта turn, мс. */
    #duration(): number {
        return performance.now() - this.#startedAt;
    }

    /**
     * Запускает стадию и нормализует результат к промису или `null`.
     * @param context Контекст стадии
     * @returns Промис, если хотя бы один хук асинхронный
     */
    #run(context: TTurnHookContext): Promise<void> | null {
        const result = this.#hooks.run(context, this.#state.hooks);
        return isPromise(result) ? (result as Promise<void>) : null;
    }
}
