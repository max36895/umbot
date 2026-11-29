/**
 * Грубая метка текущего времени в шкале `Date.now()`, мс.
 *
 * `Date.now()` — системный вызов: на Windows он стоит десятки наносекунд, то
 * есть до 14 % процессорного времени обработки простого запроса. Значение нужно
 * только метрикам времени обработки (`platformOptions.timeStart`,
 * `getProcessingTime`), которым точность в {@link CLOCK_RESOLUTION_MS} мс
 * достаточна: предупреждения о медленном ответе — секунды, ожидание занятого
 * разговора — сотни миллисекунд.
 *
 * Часы обновляются одним `setInterval`, который создаётся при первом обращении
 * и не держит процесс (`unref`). Если событийный цикл занят дольше интервала,
 * метка отстаёт: длительность, посчитанная от неё, завышается на величину
 * отставания (не больше интервала).
 *
 * @internal Внутренняя деталь производительности; в публичный API не входит.
 */
const CLOCK_RESOLUTION_MS = 10;

let current = Date.now();
let timer: NodeJS.Timeout | null = null;

/**
 * Возвращает текущее время с точностью {@link CLOCK_RESOLUTION_MS} мс.
 *
 * @returns Метка времени в шкале `Date.now()`
 */
export function coarseTime(): number {
    if (timer === null) {
        timer = setInterval(() => {
            current = Date.now();
        }, CLOCK_RESOLUTION_MS);
        timer.unref();
    }
    return current;
}
