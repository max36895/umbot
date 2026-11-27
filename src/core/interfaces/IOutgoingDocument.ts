/**
 * Источник исходящего документа. Передавайте пути и URL из доверенных источников.
 *
 * Предел платформ — 50 МБ на файл. Память зависит от источника:
 * `path` читается лениво через `openAsBlob` и целиком в память не загружается;
 * `url` скачивается целиком (с проверкой `size`) и буферизуется;
 * `buffer` уже находится в памяти вызывающего. Для больших и частых файлов
 * предпочтителен `path`; параллельные `url`-загрузки складываются по памяти.
 *
 * @example
 * ```ts
 * const file: TOutgoingDocument = { buffer: report, filename: 'report.pdf' };
 * ```
 */
export type TOutgoingDocument = {
    /** Подпись к документу, если её поддерживает платформа. */
    readonly caption?: string;
    /** Установите `false`, чтобы отправить документ без чтения и записи кэша. */
    readonly cache?: false;
} & (
    | {
          /** Локальный путь: читается лениво, без полной загрузки в память. */
          readonly path: string;
          readonly filename?: string;
          readonly url?: never;
          readonly buffer?: never;
      }
    | {
          /**
           * Публичный URL: скачивается на стороне бота целиком (не больше 50 МБ)
           * и буферизуется — память растёт на размер файла.
           */
          readonly url: string;
          /** Фактический размер файла в байтах. */
          readonly size: number;
          readonly filename?: string;
          readonly path?: never;
          readonly buffer?: never;
      }
    | {
          /** Содержимое уже в памяти вызывающего; при создании `File` может копироваться. */
          readonly buffer: Buffer;
          readonly filename: string;
          readonly path?: never;
          readonly url?: never;
      }
);
