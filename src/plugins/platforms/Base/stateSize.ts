/**
 * Оценка размера состояния диалога для голосовых платформ.
 *
 * Модуль внутренний: `Base/utils.ts` целиком реэкспортируется как публичный `pUtils`,
 * а оценка нужна только адаптерам Алисы и Маруси и в публичное API не входит.
 */

/** Вложенность, после которой состояние считается циклическим: простое состояние столько уровней не занимает. */
const MAX_STATE_DEPTH = 32;

/**
 * Верхняя граница размера значения в JSON, байты: строка — до 6 байт на кодовый
 * юнит (escape-последовательность), число — до 24 знаков, ключ — своя строка
 * плюс кавычки, двоеточие и запятая. `Infinity` — оценить нельзя: значение
 * сериализуется не как есть (`toJSON`, экземпляр класса) или вложенность
 * превышает {@link MAX_STATE_DEPTH}.
 * @param value Значение
 * @param depth Текущая вложенность
 * @returns Оценка сверху, байты
 */
function jsonSizeBound(value: unknown, depth: number): number {
    if (typeof value === 'string') {
        return value.length * 6 + 2;
    }
    if (typeof value === 'number') {
        return 24;
    }
    if (typeof value === 'boolean') {
        return 5;
    }
    if (value === null) {
        return 4;
    }
    if (typeof value !== 'object') {
        // undefined в массиве — null, в объекте поле пропускается: 4 байта покрывают оба случая.
        return value === undefined ? 4 : Number.POSITIVE_INFINITY;
    }
    if (depth > MAX_STATE_DEPTH || 'toJSON' in value) {
        return Number.POSITIVE_INFINITY;
    }
    const object = value as Record<string, unknown>;
    let total = 2;
    if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) {
            total += jsonSizeBound(object[i], depth + 1) + 1;
        }
        return total;
    }
    // Оценка верна для простых объектов: у экземпляров классов сериализация может быть своей.
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
        return Number.POSITIVE_INFINITY;
    }
    for (const key in object) {
        if (Object.hasOwn(object, key)) {
            total += key.length * 6 + 4 + jsonSizeBound(object[key], depth + 1);
        }
    }
    return total;
}

/**
 * Помещается ли состояние диалога в лимит платформы без сериализации.
 *
 * Оценка сверху размера JSON для обычного состояния — пара полей шага и
 * имени интента — с запасом ниже лимита, и точный размер не нужен. Оценка читает
 * те же поля, что и `JSON.stringify`: если она не решила исход, поля будут
 * прочитаны повторно уже при сериализации.
 * @param state Состояние ответа
 * @param maxBytes Лимит API платформы, байт
 * @returns true — состояние заведомо не больше лимита
 */
export function stateWithinLimit(state: object, maxBytes: number): boolean {
    return jsonSizeBound(state, 0) <= maxBytes;
}
