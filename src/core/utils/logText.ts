/**
 * Экранирование пользовательских значений в текстовых сообщениях лога.
 *
 * `user_id`/ключ сессии приходят из payload вебхука и на платформах без подписи
 * контролируются отправителем: перенос строки в значении подделывал бы строки
 * лога (log forging). JSON-мета и `logFormat: 'json'` экранируют сами, экранировать
 * нужно только интерполяцию в текст сообщения.
 * @internal
 */

/** Управляющие символы и разделители строк/абзацев. */
const LOG_UNSAFE = /[\p{Cc}\u2028\u2029]/u;
const LOG_UNSAFE_GLOBAL = new RegExp(LOG_UNSAFE, 'gu');

const escapeLogChar = (char: string): string =>
    `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`;

/**
 * Приводит значение из payload к строке без исключений: объект с нестроковым
 * `toString` бросил бы TypeError на пути запроса и превратил ответ в 5xx.
 * @param value Значение из payload
 * @returns Строка для журнала
 */
function toLogText(value: unknown): string {
    try {
        return typeof value === 'string' ? value : String(value);
    } catch {
        return '[unserializable]';
    }
}

/**
 * Заменяет управляющие символы и разделители строк на `\uXXXX`-эскейпы.
 * @param value Значение для вставки в текст лога
 * @returns Безопасная однострочная запись
 *
 * @internal
 */
export function escapeLogText(value: unknown): string {
    const text = toLogText(value);
    return LOG_UNSAFE.test(text) ? text.replace(LOG_UNSAFE_GLOBAL, escapeLogChar) : text;
}
