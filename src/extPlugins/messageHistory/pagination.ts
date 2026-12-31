/**
 * Общие операции страницы истории для встроенных store.
 * @internal
 */
import type { IHistoryListOptions, IHistoryMessage, IHistoryPage } from './types';

/** Размер страницы по умолчанию. */
export const DEFAULT_HISTORY_PAGE_SIZE = 50;

/** Порядок при одинаковом времени; отсутствие или недопустимое значение — без номера. */
export function historySequence(value: number | undefined): number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

/**
 * Сравнивает сообщения по времени, порядку записи и id — детерминированный порядок
 * при одинаковом `at` (пакет user+assistant).
 * @param a Первое сообщение
 * @param b Второе сообщение
 * @returns Отрицательное, 0 или положительное число для `Array.sort`
 */
export function compareHistoryMessages(a: IHistoryMessage, b: IHistoryMessage): number {
    if (a.at !== b.at) {
        return a.at - b.at;
    }
    const bySequence = historySequence(a.sequence) - historySequence(b.sequence);
    return bySequence || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/**
 * Сортирует сообщения по времени, порядку записи и id, не меняя исходный массив.
 * @param messages Сообщения
 * @returns Новый массив в хронологическом порядке
 */
export function sortHistoryMessages(messages: readonly IHistoryMessage[]): IHistoryMessage[] {
    return [...messages].sort(compareHistoryMessages);
}

/**
 * Возвращает страницу из отсортированного по возрастанию массива.
 *
 * Возрастной фильтр (`minAt`) применяется до курсора и размера страницы:
 * иначе пустая страница получала бы `hasMore` и курсор на просроченную запись.
 *
 * @param messages Сообщения в хронологическом порядке
 * @param options Размер страницы, курсор `before` и нижняя граница `minAt`
 * @param cursorOf Курсор записи, если её id может повторяться
 * @returns Страница и признак наличия более старых сообщений
 */
export function paginateHistory(
    messages: readonly IHistoryMessage[],
    options: IHistoryListOptions = {},
    cursorOf?: (message: IHistoryMessage) => string,
): IHistoryPage {
    const limit =
        typeof options.limit === 'number' && options.limit > 0
            ? Math.max(1, Math.floor(options.limit))
            : DEFAULT_HISTORY_PAGE_SIZE;
    const minAt = options.minAt;
    const alive =
        typeof minAt === 'number' && Number.isFinite(minAt)
            ? messages.filter((message) => message.at >= minAt)
            : messages;
    let end = alive.length;
    const before = options.before;
    if (before) {
        const cursorIndex = cursorOf
            ? alive.findLastIndex((message) => cursorOf(message) === before)
            : -1;
        const index =
            cursorIndex >= 0
                ? cursorIndex
                : alive.findLastIndex((message) => message.id === before);
        if (index >= 0) {
            end = index;
        }
    }
    const start = Math.max(0, end - limit);
    const page = alive.slice(start, end).map((message) => ({ ...message }));
    const hasMore = start > 0;
    const first = alive[start];
    return {
        messages: page,
        hasMore,
        nextBefore: hasMore && first ? (cursorOf?.(first) ?? first.id) : null,
    };
}
