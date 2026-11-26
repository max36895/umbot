/**
 * Источник исходящего документа. Передавайте пути и URL из доверенных источников.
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
          readonly path: string;
          readonly filename?: string;
          readonly url?: never;
          readonly buffer?: never;
      }
    | {
          readonly url: string;
          /** Фактический размер файла в байтах. */
          readonly size: number;
          readonly filename?: string;
          readonly path?: never;
          readonly buffer?: never;
      }
    | {
          readonly buffer: Buffer;
          readonly filename: string;
          readonly path?: never;
          readonly url?: never;
      }
);
