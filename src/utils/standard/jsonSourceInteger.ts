/** Поле верхнего уровня, для которого потребителю нужна точность исходного JSON. */
export const JSON_SOURCE_INTEGER = Symbol('jsonSourceInteger');

export interface IJsonSourceInteger {
    readonly [JSON_SOURCE_INTEGER]?: string | undefined;
}

const MEMBER_SEPARATOR = /\s*:/y;
const DECIMAL_MEMBER = /\s*:\s*(-?\d+)(?=[\s,}])/y;

/** Находит конец строки в уже проверенном JSON. */
function jsonStringEnd(source: string, start: number): number {
    let end = start;
    for (;;) {
        end = source.indexOf('"', end + 1);
        let preceding = end;
        while (source[preceding - 1] === '\\') {
            preceding--;
        }
        if ((end - preceding) % 2 === 0) {
            return end;
        }
    }
}

/** Ищет последнее определение свойства верхнего уровня по правилам JSON.parse. */
function lastMemberNameEnd(source: string, key: string, literalKey: string): number {
    let depth = 0;
    let nameEnd = -1;
    for (let index = 0; index < source.length; index++) {
        const char = source[index];
        if (char === '{' || char === '[') {
            depth++;
        } else if (char === '}' || char === ']') {
            depth--;
        } else if (char === '"') {
            const start = index;
            index = jsonStringEnd(source, start);
            if (depth !== 1) {
                continue;
            }
            MEMBER_SEPARATOR.lastIndex = index + 1;
            if (!MEMBER_SEPARATOR.test(source)) {
                continue;
            }
            const text = source.slice(start, index + 1);
            if (text === literalKey || (text.includes('\\') && JSON.parse(text) === key)) {
                nameEnd = index + 1;
            }
        }
    }
    return nameEnd;
}

/**
 * Восстанавливает десятичный идентификатор после JSON.parse. Разбор JSON уже проверил
 * синтаксис: ищем только токены строк и границы вложенности. Ключ может быть записан
 * с экранированием или встречаться несколько раз, как при обычном JSON.parse.
 * @param value Результат разбора JSON
 * @param source Исходная строка JSON
 * @param key Имя поля верхнего уровня
 */
export function restoreJsonInteger(value: unknown, source: string, key: string): void {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return;
    }
    const record = value as Record<string, unknown>;
    const parsed = record[key];
    if (typeof parsed !== 'number' || Number.isSafeInteger(parsed) || !Object.hasOwn(record, key)) {
        return;
    }
    const literalKey = `"${key}"`;
    const first = source.indexOf(literalKey);
    // Собственное поле уже найдено в разобранном объекте. Единственное буквальное
    // вхождение без экранирования гарантированно соответствует этому полю.
    const nameEnd =
        first >= 0 && !source.includes('\\') && source.indexOf(literalKey, first + 1) === -1
            ? first + literalKey.length
            : lastMemberNameEnd(source, key, literalKey);
    if (nameEnd < 0) {
        return;
    }
    DECIMAL_MEMBER.lastIndex = nameEnd;
    const integer = DECIMAL_MEMBER.exec(source)?.[1];
    if (integer !== undefined) {
        record[key] = integer;
    }
}
