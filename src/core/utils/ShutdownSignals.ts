/**
 * Предельное время graceful shutdown по умолчанию, мс.
 * @internal
 */
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;

/** Node заменяет задержки больше этого значения на 1 мс. @internal */
export const MAX_SHUTDOWN_TIMEOUT_MS = 2_147_483_647;

/**
 * Подписки на SIGTERM/SIGINT для graceful shutdown.
 *
 * Механизм общий для HTTP-сервера и long polling: оба вызывают {@link ensure}
 * при старте, поэтому повторный `start()`/`startPolling()` не копит обработчики —
 * прежние подписки снимаются.
 *
 * Внутренний класс ядра: владелец — `Bot`, колбек выключения (`#gracefulShutdown`)
 * остаётся на уровне приложения.
 * @internal
 */
export class ShutdownSignals {
    /**
     * Обработчики сигналов для удаления при повторном ensure()
     */
    #sigtermHandler: (() => void) | null = null;
    #sigintHandler: (() => void) | null = null;

    /**
     * Таймер страховочного выхода; `null` — не взведён или уже снят.
     */
    #forceExitTimer: ReturnType<typeof setTimeout> | null = null;

    readonly #onShutdown: () => void;

    constructor(onShutdown: () => void) {
        this.#onShutdown = onShutdown;
    }

    /**
     * Подписывает graceful shutdown на SIGTERM/SIGINT: при завершении процесса
     * закрываются подключения и освобождаются ресурсы. Прежние обработчики
     * снимаются — повторный start() или startPolling() не копит подписки.
     */
    ensure(): void {
        if (this.#sigtermHandler) {
            process.removeListener('SIGTERM', this.#sigtermHandler);
        }
        if (this.#sigintHandler) {
            process.removeListener('SIGINT', this.#sigintHandler);
        }
        this.#sigtermHandler = this.#onShutdown;
        this.#sigintHandler = this.#onShutdown;
        process.once('SIGTERM', this.#sigtermHandler);
        process.once('SIGINT', this.#sigintHandler);
    }

    /**
     * Взводит страховку принудительного выхода: если после graceful shutdown
     * event loop продолжают держать чужие дескрипторы (плагины, БД-драйверы),
     * процесс всё равно завершится через `ms`. Таймер unref'нут: при чистом
     * цикле процесс выходит сам, не дожидаясь тайм-аута.
     * @param ms Через сколько миллисекунд принудительно выйти
     * @param exitCode Код выхода: 1 — работа могла быть потеряна (остановка не
     *   успела завершиться), 0 — очистка завершена, остались только чужие дескрипторы
     */
    armForceExit(ms: number, exitCode: number = 1): void {
        this.cancelForceExit();
        this.#forceExitTimer = setTimeout(() => {
            this.#forceExitTimer = null;
            process.exit(exitCode);
        }, ms);
        this.#forceExitTimer.unref();
    }

    /**
     * Снимает подписки на SIGTERM/SIGINT. Таймер действует до конца остановки.
     */
    remove(): void {
        if (this.#sigtermHandler) {
            process.removeListener('SIGTERM', this.#sigtermHandler);
            this.#sigtermHandler = null;
        }
        if (this.#sigintHandler) {
            process.removeListener('SIGINT', this.#sigintHandler);
            this.#sigintHandler = null;
        }
    }

    /** Отменяет страховку выхода, если она ещё действует. */
    cancelForceExit(): void {
        if (this.#forceExitTimer) {
            clearTimeout(this.#forceExitTimer);
            this.#forceExitTimer = null;
        }
    }
}
