/**
 * Общие операции страницы истории для встроенных store.
 * @internal
 */
import type { IHistoryListOptions, IHistoryMessage, IHistoryPage } from './types';

/** Размер страницы по умолчанию. */
export const DEFAULT_HISTORY_PAGE_SIZE = 50;

/**
 * Сравнивает сообщения по времени, затем по id — детерминированный порядок
 * при одинаковом `at` (пакет user+assistant).
 * @param a Первое сообщение
 * @param b Второе сообщение
 * @returns Отрицательное, 0 или положительное число для `Array.sort`
 */
export function compareHistoryMessages(a: IHistoryMessage, b: IHistoryMessage): number {
    if (a.at !== b.at) {
        return a.at - b.at;
    }
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Сортирует сообщения по времени и id, не меняя исходный массив.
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
 * @returns Страница и признак наличия более старых сообщений
 */
export function paginateHistory(
    messages: readonly IHistoryMessage[],
    options: IHistoryListOptions = {},
): IHistoryPage {
    const limit =
        typeof options.limit === 'number' && options.limit > 0
            ? Math.floor(options.limit)
            : DEFAULT_HISTORY_PAGE_SIZE;
    const minAt = options.minAt;
    const alive =
        typeof minAt === 'number' && Number.isFinite(minAt)
            ? messages.filter((message) => message.at >= minAt)
            : messages;
    let end = alive.length;
    if (options.before) {
        // Ищем ПОСЛЕДНЕЕ вхождение курсора: id может повторяться (несколько
        // callback-нажатий на одном сообщении бота), и первое вхождение указывало
        // бы границу раньше предыдущей страницы — страница сокращалась бы и
        // следующая пагинация возвращала пустой результат.
        let index = -1;
        for (let i = alive.length - 1; i >= 0; i--) {
            if (alive[i]?.id === options.before) {
                index = i;
                break;
            }
        }
        // Неизвестный курсор (истёк TTL, сменился store) не ломает чтение:
        // возвращаем самую свежую страницу.
        end = index >= 0 ? index : alive.length;
    }
    const start = Math.max(0, end - limit);
    const page = alive.slice(start, end).map((message) => ({ ...message }));
    const hasMore = start > 0;
    return {
        messages: page,
        hasMore,
        nextBefore: hasMore && page[0] ? page[0].id : null,
    };
}
