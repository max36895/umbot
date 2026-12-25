/**
 * Подключает модуль при первом обращении и запоминает его.
 *
 * Тяжёлый встроенный модуль иначе грузится при импорте фреймворка и удлиняет
 * холодный старт каждому приложению, даже когда модуль ему не нужен.
 * @param load Подключение модуля
 * @returns Функция, возвращающая модуль
 *
 * @example
 * ```ts
 * const getZlib = lazyModule(() => require('node:zlib') as typeof import('node:zlib'));
 * // node:zlib загружен здесь, а не при импорте файла.
 * getZlib().gzipSync('текст');
 * ```
 */
export function lazyModule<T>(load: () => T): () => T {
    let loaded: T | undefined;
    return () => (loaded ??= load());
}

/**
 * `node:crypto` с загрузкой при первом обращении: модуль нужен не раньше первого
 * хэша, подписи или случайного id, а на импорте удлиняет холодный старт.
 * @returns Модуль `node:crypto`
 */
export const getCrypto = lazyModule(() => require('node:crypto') as typeof import('node:crypto'));
