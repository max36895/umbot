/** Поле верхнего уровня, для которого потребителю нужна точность исходного JSON. */
export const JSON_SOURCE_INTEGER = Symbol('jsonSourceInteger');

export interface IJsonSourceInteger {
    readonly [JSON_SOURCE_INTEGER]?: string | undefined;
}

// JSON допускает только эти четыре пробельных символа вне строк.
function isJsonWhitespace(char: string | undefined): boolean {
    return char === ' ' || char === '\t' || char === '\n' || char === '\r';
}

function skipJsonWhitespace(source: string, start: number): number {
    let index = start;
    while (isJsonWhitespace(source[index])) {
        index++;
    }
    return index;
}

/** Читает целочисленный токен, не сканируя дробь или экспоненту. */
function decimalMember(source: string, nameEnd: number): string | undefined {
    const colon = skipJsonWhitespace(source, nameEnd);
    if (source[colon] !== ':') {
        return undefined;
    }
    const start = skipJsonWhitespace(source, colon + 1);
    let end = source[start] === '-' ? start + 1 : start;
    const digitsStart = end;
    while (source.charCodeAt(end) >= 48 && source.charCodeAt(end) <= 57) {
        end++;
    }
    const next = source[end];
    if (end === digitsStart || (next !== ',' && next !== '}' && !isJsonWhitespace(next))) {
        return undefined;
    }
    return source.slice(start, end);
}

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
            if (source[skipJsonWhitespace(source, index + 1)] !== ':') {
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
    const integer = decimalMember(source, nameEnd);
    if (integer !== undefined) {
        record[key] = integer;
    }
}
