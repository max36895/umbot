/**
 * Категория вложения. `unknown` — вложение распознано, но не относится
 * ни к одной из основных категорий.
 */
export type TAttachmentKind =
    'photo' | 'voice' | 'audio' | 'video' | 'document' | 'sticker' | 'unknown';

/**
 * Параметры загрузки {@link IAttachment.download}.
 *
 * @example
 * ```ts
 * const file = await attachment.download({ maxBytes: 20 * 1024 * 1024, timeoutMs: 60_000 });
 * ```
 */
export interface IAttachmentDownloadOptions {
    /**
     * Предел размера файла в байтах: больший файл не загружается (результат
     * `null`, предупреждение в логе). По умолчанию 20 МБ — предельный размер,
     * который Telegram отдаёт через getFile.
     * @defaultValue 20971520
     */
    maxBytes?: number;
    /**
     * Тайм-аут загрузки в миллисекундах, включая ответ сервера и чтение тела.
     * @defaultValue 30000
     */
    timeoutMs?: number;
    /**
     * Хосты, на которые разрешены редиректы (host или host:port, без wildcard).
     * По умолчанию — только исходный хост и порт. Telegram-файлы не следуют
     * редиректам даже при заданном списке: URL содержит токен бота.
     * @example `await attachment.download({ allowRedirectHosts: ['cdn.example', 'files.example:8443'] });`
     */
    allowRedirectHosts?: readonly string[];
    /**
     * Разрешить загрузку с приватных и зарезервированных адресов (loopback,
     * 10/8, 172.16/12, 192.168/16, link-local включая метаданные облака и др.).
     * По умолчанию `false`: ссылка на файл приходит из payload вебхука, который
     * на платформах без подписи контролирует отправитель, и запрос на
     * приватный адрес — это SSRF во внутреннюю сеть. Включайте только если бот
     * действительно скачивает файлы со своего внутреннего сервиса.
     * @defaultValue false
     */
    allowPrivateHosts?: boolean;
}

/**
 * Нормализованное вложение входящего запроса. Строится из `requestObject`
 * платформы; собственно файл НЕ загружен — {@link IAttachment.download} читает
 * его лениво, при обращении обработчика.
 */
export interface IAttachment {
    /** Категория файла. */
    kind: TAttachmentKind;
    /** Имя платформы запроса (`'telegram'`, `'vk'`, …). */
    platform: string;
    /** MIME-тип, если платформа его передаёт. */
    mimeType: string | null;
    /** Имя файла, если платформа его передаёт. */
    fileName: string | null;
    /** Размер в байтах, если платформа его передаёт. */
    fileSize: number | null;
    /**
     * Ссылка на файл, если адаптер её передаёт. Может требовать авторизации.
     */
    url: string | null;
    /**
     * Нативная структура платформы (массив размеров фото, объект document, …).
     * Только для чтения: это часть `requestObject`.
     */
    native: unknown;
    /**
     * Скачивает файл. Повторный вызов скачивает заново (кэша нет: файл может
     * быть большим, а повторная загрузка — редкий сценарий). URL из payload
     * платформы на приватные адреса (loopback, локальные сети, метаданные
     * облака) не загружается — защита от SSRF; разрешение — опция
     * `allowPrivateHosts`.
     * @param options Предел размера, общий тайм-аут, разрешённые хосты редиректов
     *   и приватных адресов
     * @returns Содержимое файла; `null` — платформа не даёт способа загрузки,
     *   токена нет, файл больше предела, сервер отказал или хост запрещён
     */
    download(options?: IAttachmentDownloadOptions): Promise<Buffer | null>;
}
