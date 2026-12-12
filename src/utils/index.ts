/**
 * Публичная точка входа `umbot/utils`: набор вспомогательных инструментов для разработки.
 *
 * Модуль содержит:
 * - Утилиты для работы с текстом
 * - Стандартные утилиты для работы с данными
 * - Безопасную компиляцию регулярных выражений
 *
 * ### Text
 * Класс для работы с текстом, предоставляющий статические методы для:
 * - Обрезки текста
 * - Поиска вхождений
 * - Проверки схожести текстов
 * - Работы с окончаниями слов
 *
 * #### Обрезка текста
 * ```ts
 * import { Text } from 'umbot/utils';
 *
 * const text = 'testing long long text';
 *
 * // Обрезка с троеточием
 * Text.resize(text, 7); // -> 'test...'
 *
 * // Обрезка без троеточия
 * Text.resize(text, 7, false); // -> 'testing'
 * ```
 *
 * #### Поиск вхождений
 * Метод для поиска подстроки или массива подстрок в тексте
 * ```ts
 * import { Text } from 'umbot/utils';
 *
 * const text = 'testing long long text';
 *
 * // Поиск одной подстроки
 * Text.isSayText('test', text); // -> true
 *
 * // Поиск одной из подстрок
 * Text.isSayText(['long', 'test'], text); // -> true
 *
 * // Поиск по регулярному выражению
 * // При передаче строки в JavaScript нужно экранировать обратный слеш:
 * // '\b' в строке = один символ (backspace), '\\b' = два символа (\ + b)
 * Text.isSayText(['and', '\\btext\\b'], text, true); // -> true
 * ```
 *
 * #### Проверка схожести текстов
 * Метод для определения степени схожести двух текстов
 * ```ts
 * import { Text } from 'umbot/utils';
 *
 * // Тексты совпадают на 100%
 * Text.textSimilarity('test', 'test', 90);
 * // -> {
 * //   percent: 100,
 * //   index: 0,
 * //   status: true,
 * //   text: 'test'
 * // }
 *
 * // Тексты не совпадают (LCS = 1 символ — 25% схожести)
 * Text.textSimilarity('test', 'demo', 90);
 * // -> {
 * //   percent: 25,
 * //   index: 0,
 * //   status: false,
 * //   text: 'demo'
 * // }
 * ```
 *
 * #### Работа с окончаниями слов
 * Метод для выбора правильного окончания слова в зависимости от числа
 * ```ts
 * import { Text } from 'umbot/utils';
 *
 * const titles = [
 *   'Яблоко',  // 1
 *   'Яблока',  // 2-4
 *   'Яблок'    // 5-20
 * ];
 *
 * Text.getEnding(1, titles);    // -> 'Яблоко'
 * Text.getEnding(2, titles);    // -> 'Яблока'
 * Text.getEnding(10, titles);   // -> 'Яблок'
 *
 * // Принудительный выбор формы
 * Text.getEnding(10, titles, 0); // -> 'Яблоко'
 * ```
 *
 * @packageDocumentation
 * @module utils
 */
export {
    fread,
    freadSync,
    fwrite,
    fwriteSync,
    getFileInfo,
    getFileInfoSync,
    httpBuildQuery,
    isDir,
    isDirSync,
    isFile,
    isFileSync,
    keysCount,
    mkdir,
    mkdirSync,
    rand,
    safeStringify,
    saveData,
    saveDataSync,
    similarText,
    stdin,
    stripTags,
    unlink,
    unlinkSync,
} from './standard/util';
export type { FileOperationResult, IGetParams } from './standard/util';
export { Text } from './standard/Text';
export type { ITextSimilarity, TPattern, TPatternReg } from './standard/Text';
export { __$usedRe2, getRegExp, getRegExpOrSelf, isRegex } from './standard/RegExp';
export type { TPatternRegExp } from './standard/RegExp';
export { isPromise } from './isPromise';
export { loadEnvFile } from './EnvConfig';
export type { IEnvConfig, IEnvConfigStatus } from './EnvConfig';
