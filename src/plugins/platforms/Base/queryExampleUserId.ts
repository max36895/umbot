/** Ключи (платформа:userId), для которых уже предупреждали о нечисловом идентификаторе. */
const warnedNonNumericUserIds = new Set<string>();

/**
 * Идентификатор пользователя для примера webhook-запроса (`getQueryExample`,
 * BotTest). Целочисленный идентификатор в безопасном диапазоне преобразуется
 * в число. Остальные значения сохраняются строкой для ключа сессии.
 * @param userId Идентификатор пользователя из параметров `simulate`
 * @param platformName Имя платформы (для текста предупреждения и дедупликации)
 * @param logWarn Логгер предупреждений адаптера (может отсутствовать до init)
 * @returns Число, если userId числовой, иначе исходная строка
 *
 * @example
 * ```ts
 * chat: { id: queryExampleUserId(userId, this.platformName, (m) => this.appContext?.logWarn(m)) }
 * ```
 */
export function queryExampleUserId(
    userId: string,
    platformName: string,
    logWarn?: (message: string) => void,
): string | number {
    const numeric = Number(userId);
    if (userId.trim() !== '' && Number.isSafeInteger(numeric)) {
        return numeric;
    }
    const key = `${platformName}:${userId}`;
    if (logWarn && !warnedNonNumericUserIds.has(key)) {
        // Набор живёт на пути локального теста и ограничен практически: при
        // аномальном числе уникальных нечисловых userId он сбрасывается.
        if (warnedNonNumericUserIds.size > 512) {
            warnedNonNumericUserIds.clear();
        }
        warnedNonNumericUserIds.add(key);
        logWarn(
            `getQueryExample(): userId "${userId}" не числовой — в примере запроса "${platformName}" ` +
                'идентификатор оставлен строкой. Для платформ с числовыми id (Telegram, VK, MAX) ' +
                'передавайте числовой userId, если проверяете формат запроса платформы.',
        );
    }
    return userId;
}
