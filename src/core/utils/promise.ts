/**
 * Общие хелперы для работы с промисами во внутренних подсистемах ядра.
 * @internal
 */

/**
 * Предел задержки `setTimeout`/`setInterval` в Node (2^31 − 1 мс): большее
 * значение переполняется и срабатывает через 1 мс с `TimeoutOverflowWarning`.
 */
export const MAX_TIMER_MS = 2 ** 31 - 1;

/** Проверяет значение задержки до округления и ограничения таймера. */
export function isPositiveTimerDelay(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/**
 * Приводит положительную задержку таймера к диапазону `[1, MAX_TIMER_MS]`:
 * дробные округляются вниз, слишком большие значения ограничиваются пределом Node.
 * @param ms Задержка, мс (конечное положительное число)
 * @returns Целая задержка в допустимом диапазоне
 */
export function clampTimerMs(ms: number): number {
    return Math.min(Math.max(1, Math.floor(ms)), MAX_TIMER_MS);
}

/**
 * Ждёт завершения промиса, но не дольше `ms`. Отказ промиса не пробрасывается.
 * @param promise Промис, завершения которого ждём
 * @param ms Предел ожидания, мс
 * @returns Значение промиса; `undefined` — промис отклонён или предел истёк
 */
export function waitWithLimit<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
    return new Promise((resolve) => {
        const timer = setTimeout(() => resolve(undefined), ms);
        timer.unref();
        const done = (value?: T): void => {
            clearTimeout(timer);
            resolve(value);
        };
        promise.then(done, () => done());
    });
}

/**
 * Пауза, которая завершается досрочно при остановке по сигналу.
 * Таймер без `unref()`: пауза между запросами обновлений должна держать процесс,
 * как держит его сам запрос long polling.
 * @param ms Длительность паузы, мс
 * @param signal Сигнал остановки; без сигнала пауза просто выдерживается
 * @returns Промис, выполненный по истечении паузы или при остановке
 */
export function delayUnlessAborted(ms: number, signal?: AbortSignal | null): Promise<void> {
    return new Promise((resolve) => {
        if (signal?.aborted) {
            resolve();
            return;
        }
        const onAbort = (): void => {
            clearTimeout(timer);
            resolve();
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}
