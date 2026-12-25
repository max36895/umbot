/**
 * Ключ разговорной сессии: пользователь и чат.
 *
 * Личный диалог с числовым id или строковым без «_» сохраняет ключ `userId` —
 * записи прежних версий читаются без миграции. Группа или тема получает
 * `userId_chatId[_threadId]`. Строковые id с «_» собираются в JSON-массив:
 * склейка через разделитель дала бы один ключ разным разговорам.
 */

/**
 * Символы, которые `JSON.stringify` экранирует: кавычка, обратный слеш,
 * управляющие и одиночные суррогаты. Класс накрывает и парные суррогаты
 * (кодовые единицы эмодзи) с запасом — они идут медленным путём, результат тот же.
 */
// eslint-disable-next-line no-control-regex -- JSON.stringify экранирует именно эти символы
const JSON_ESCAPED = /["\\\u0000-\u001f\ud800-\udfff]/;

/**
 * Строка в форме JSON-массива из одного элемента — как `JSON.stringify([key])`.
 * Строка без экранируемых символов собирается конкатенацией.
 * @param key Часть ключа
 * @returns `["key"]`
 */
function singleJsonKey(key: string): string {
    return JSON_ESCAPED.test(key) ? JSON.stringify([key]) : `["${key}"]`;
}

/**
 * Ключ личного диалога: строковый id с «_» собирается в JSON-массив.
 * @param userId Идентификатор пользователя
 * @param userKey Он же строкой
 * @returns Ключ разговорной сессии
 */
function personalSessionKey(userId: string | number, userKey: string): string {
    return typeof userId === 'string' && userId.includes('_') ? singleJsonKey(userKey) : userKey;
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
 * @param persistent Сохраняет формат записей БД, включая личные чаты с темой
 * @returns Ключ разговорной сессии
 */
export function formatSessionKey(
    userId: string | number,
    chatId: string | number | null | undefined,
    threadId: string | number | null | undefined,
    persistent = false,
): string {
    const userKey = typeof userId === 'string' ? userId : String(userId);
    const chatKey = chatId == null || chatId === '' || chatId === userId ? userKey : String(chatId);
    const reserved = !persistent && typeof userId === 'string' && userId.startsWith('[');
    if (chatKey === userKey) {
        // Тема личного чата и похожий на JSON идентификатор не должны делить сессию.
        if (!persistent && threadId != null) {
            return JSON.stringify([userKey, userKey, String(threadId)]);
        }
        return reserved ? singleJsonKey(userKey) : personalSessionKey(userId, userKey);
    }
    const threadKey =
        threadId === null || threadId === undefined
            ? null
            : typeof threadId === 'string'
              ? threadId
              : String(threadId);
    if (!reserved && !needsJsonSessionKey(userId, chatId, threadId)) {
        return threadKey === null ? `${userKey}_${chatKey}` : `${userKey}_${chatKey}_${threadKey}`;
    }
    return JSON.stringify(threadKey === null ? [userKey, chatKey] : [userKey, chatKey, threadKey]);
}
