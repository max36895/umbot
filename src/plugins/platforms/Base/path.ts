import { BotBadRequestError } from '../../../core/utils/errors';

/** Символы, которые делят путь или открывают query/fragment. */
// eslint-disable-next-line no-control-regex -- управляющие символы запрещены намеренно
const UNSAFE_PATH_CHARS = /[/\\?#\u0000-\u001f\u007f]/;

/**
 * Кодирует значение как один сегмент URL-пути.
 *
 * `encodeURIComponent` не экранирует `.` и `..`: URL-парсер нормализует такие
 * сегменты и уводит запрос в соседний endpoint. Разделители пути и query
 * запрещены, а не кодируются — сегмент из payload не должен менять адрес.
 * @param value Значение сегмента
 * @returns Percent-encoded сегмент
 * @throws {BotBadRequestError} Если значение пустое, не строка/число или содержит разделители
 * @example
 * ```ts
 * encodePathSegment('42'); // -> '42'
 * encodePathSegment('../admin'); // -> BotBadRequestError
 * ```
 */
export function encodePathSegment(value: unknown): string {
    // Нестроковое значение из payload — не идентификатор: приведение через String()
    // бросило бы TypeError на объекте без строкового toString.
    const segment =
        typeof value === 'string' ? value : typeof value === 'number' ? String(value) : '';
    if (!segment || segment === '.' || segment === '..' || UNSAFE_PATH_CHARS.test(segment)) {
        throw new BotBadRequestError('Недопустимый идентификатор в адресе запроса.');
    }
    return encodeURIComponent(segment);
}
