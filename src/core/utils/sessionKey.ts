/**
 * Ключ разговорной сессии: пользователь и чат.
 *
 * Личный диалог с числовым id или строковым без «_» сохраняет ключ `userId` —
 * записи прежних версий читаются без миграции. Группа или тема получает
 * `userId_chatId[_threadId]`. Строковые id с «_» собираются в JSON-массив:
 * склейка через разделитель дала бы один ключ разным разговорам.
 */

/**
 * Ключ личного диалога: строковый id с «_» собирается в JSON-массив.
 * @param userId Идентификатор пользователя
 * @param userKey Он же строкой
 * @returns Ключ разговорной сессии
 */
function personalSessionKey(userId: string | number, userKey: string): string {
    return typeof userId === 'string' && userId.includes('_') ? JSON.stringify([userKey]) : userKey;
}

/**
 * Нужен ли JSON-ключ: «_» в любой строковой части делает склейку неоднозначной.
 * @param userId Идентификатор пользователя
 * @param chatId Идентификатор чата
 * @param threadId Идентификатор темы
 * @returns `true`, если части ключа нужно сериализовать в JSON
 */
function needsJsonSessionKey(
    userId: string | number,
    chatId: string | number | null | undefined,
    threadId: string | number | null | undefined,
): boolean {
    return (
        (typeof userId === 'string' && userId.includes('_')) ||
        (typeof chatId === 'string' && chatId.includes('_')) ||
        (typeof threadId === 'string' && threadId.includes('_'))
    );
}

/**
 * Собирает ключ разговора: личный чат — `userId`, группа или тема —
 * `userId_chatId[_threadId]`. Строковые id с «_» дают JSON-массив.
 * @param userId Идентификатор человека (непустой)
 * @param chatId Идентификатор чата
 * @param threadId Идентификатор темы форума
 * @returns Ключ разговорной сессии
 */
export function formatSessionKey(
    userId: string | number,
    chatId: string | number | null | undefined,
    threadId: string | number | null | undefined,
): string {
    const userKey = typeof userId === 'string' ? userId : String(userId);
    if (chatId === null || chatId === undefined || chatId === '' || chatId === userId) {
        return personalSessionKey(userId, userKey);
    }
    const chatKey = typeof chatId === 'string' ? chatId : String(chatId);
    if (chatKey === userKey) {
        return personalSessionKey(userId, userKey);
    }
    const threadKey =
        threadId === null || threadId === undefined
            ? null
            : typeof threadId === 'string'
              ? threadId
              : String(threadId);
    if (!needsJsonSessionKey(userId, chatId, threadId)) {
        return threadKey === null ? `${userKey}_${chatKey}` : `${userKey}_${chatKey}_${threadKey}`;
    }
    return JSON.stringify(threadKey === null ? [userKey, chatKey] : [userKey, chatKey, threadKey]);
}
