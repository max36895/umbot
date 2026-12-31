/**
 * Проверяет необязательный идентификатор из payload до формирования ключа сессии.
 * null/undefined и пустая строка сохраняют семантику запроса без пользователя.
 * @param value Значение идентификатора
 * @returns true для отсутствующего или скалярного идентификатора
 * @internal
 */
export function isOptionalUserId(value: unknown): value is string | number | null | undefined {
    return (
        value == null ||
        typeof value === 'string' ||
        (typeof value === 'number' && Number.isFinite(value))
    );
}
