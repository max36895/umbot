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
const LOG_UNSAFE = /[\p{Cc}\u2028\u2029]/gu;

const escapeLogChar = (char: string): string =>
    `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`;

/**
 * Заменяет управляющие символы и разделители строк на `\uXXXX`-эскейпы.
 * @param value Значение для вставки в текст лога
 * @returns Безопасная однострочная запись
 *
 * @internal
 */
export function escapeLogText(value: string | number): string {
    return String(value).replace(LOG_UNSAFE, escapeLogChar);
}
