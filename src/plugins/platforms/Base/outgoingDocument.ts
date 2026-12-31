import { getCrypto } from '../../../utils/lazyModule';
import { openAsBlob } from 'node:fs';
import { basename } from 'node:path';
import type { AppContext } from '../../../core/AppContext';
import type { TOutgoingDocument } from '../../../core/interfaces/IOutgoingDocument';
import { DOCUMENT_TOKEN_TTL_MS, DocumentTokens } from '../../../models/DocumentTokens';
import { downloadAttachmentFile } from './attachmentFile';

/** Единый предел буферизации документа перед multipart-загрузкой. */
const MAX_DOCUMENT_BYTES = 50 * 1024 * 1024;

type TSendDocument = (file: File | string) => Promise<{
    sent: boolean;
    token?: string | undefined;
    /** Платформа отклонила запрос с кэшированным токеном — файл нужно загрузить заново. */
    reload?: boolean;
}>;

export function getDocumentUrl(source: { url: string; size: number }): URL | null {
    if (
        !Number.isSafeInteger(source.size) ||
        source.size <= 0 ||
        source.size > MAX_DOCUMENT_BYTES
    ) {
        return null;
    }
    const url = URL.parse(source.url);
    return url &&
        (url.protocol === 'https:' || url.protocol === 'http:') &&
        !url.username &&
        !url.password
        ? url
        : null;
}

async function readDocument(context: AppContext, source: TOutgoingDocument): Promise<File | null> {
    if (source.buffer !== undefined) {
        return source.buffer.length > 0 && source.buffer.length <= MAX_DOCUMENT_BYTES
            ? new File([new Uint8Array(source.buffer)], source.filename)
            : null;
    }
    if (source.path !== undefined) {
        const blob = await openAsBlob(source.path);
        return blob.size > 0 && blob.size <= MAX_DOCUMENT_BYTES
            ? new File([blob], source.filename ?? basename(source.path))
            : null;
    }
    const url = getDocumentUrl(source);
    if (!url) {
        return null;
    }
    const data = await downloadAttachmentFile(
        context,
        url.href,
        {
            maxBytes: source.size,
            ...(source.allowPrivateHosts === true ? { allowPrivateHosts: true } : {}),
        },
        { redirect: 'error' },
    );
    return data?.length === source.size
        ? new File(
              [new Uint8Array(data)],
              source.filename ?? decodeURIComponent(basename(url.pathname)),
          )
        : null;
}

/**
 * Проверяет срок действия токена. Значение приходит из любого DB-адаптера:
 * Mongo отдаёт `Date`, FileAdapter — ISO-строку; отсутствие поля означает
 * старую запись без срока и документ загружается заново.
 * @param value Поле `expiresAt` из кэша
 * @returns `true`, если токен использовать нельзя
 */
function isExpiredDocumentToken(value: unknown): boolean {
    const time =
        value instanceof Date
            ? value.getTime()
            : typeof value === 'number'
              ? value
              : typeof value === 'string'
                ? Date.parse(value)
                : Number.NaN;
    return !Number.isFinite(time) || time <= Date.now();
}

/**
 * Пробует отправить документ по сохранённому токену. При сбое доставки
 * сохраняет токен и возвращает результат первой отправки; при явном отказе
 * платформы по токену удаляет запись и возвращает `null` для загрузки файла.
 * @param context Контекст приложения
 * @param model Запись кэша
 * @param send Отправка по токену или файлу
 * @returns Результат отправки или `null`, если требуется загрузка файла
 */
async function sendCachedDocument(
    context: AppContext,
    model: DocumentTokens,
    send: TSendDocument,
): Promise<boolean | null> {
    let token: unknown;
    let expiresAt: unknown;
    try {
        const found = await model.selectOne();
        token = found.data?.token;
        expiresAt = found.data?.expiresAt;
    } catch {
        context.logWarn('sendDocument(): не удалось прочитать кэш токенов.');
        return null;
    }
    if (typeof token !== 'string' || token.length === 0) {
        return null;
    }
    if (!isExpiredDocumentToken(expiresAt)) {
        const cached = await send(token);
        if (cached.sent || !cached.reload) {
            return cached.sent;
        }
    }
    try {
        await model.removeIfUnchanged(token, expiresAt);
    } catch {
        context.logWarn('sendDocument(): не удалось удалить недействительный токен из кэша.');
    }
    return null;
}

/** Отправляет документ и сохраняет выданный платформой токен после успеха. */
export async function sendUploadedDocument(
    context: AppContext,
    source: TOutgoingDocument,
    scope: readonly (string | number)[],
    send: TSendDocument,
): Promise<boolean> {
    let file: File | null;
    let key: string | undefined;
    try {
        file = await readDocument(context, source);
        if (!file?.name || /[\\/\r\n\0]/u.test(file.name)) {
            context.logWarn('sendDocument(): неверный источник, размер или имя файла.');
            return false;
        }
        if (source.cache !== false && context.database.adapter) {
            const hash = getCrypto()
                .createHash('sha256')
                .update(JSON.stringify([...scope, file.name]));
            for await (const chunk of file.stream() as unknown as AsyncIterable<Uint8Array>) {
                hash.update(chunk);
            }
            key = hash.digest('hex');
        }
    } catch {
        context.logWarn('sendDocument(): не удалось прочитать файл.');
        return false;
    }
    if (key === undefined) {
        return (await send(file)).sent;
    }
    const model = new DocumentTokens(context, key);
    const cached = await sendCachedDocument(context, model, send);
    if (cached !== null) {
        return cached;
    }
    const result = await send(file);
    if (result.sent && result.token) {
        model.token = result.token;
        model.expiresAt = new Date(Date.now() + DOCUMENT_TOKEN_TTL_MS).toISOString();
        try {
            if (!(await model.save(true))) {
                context.logWarn('sendDocument(): не удалось записать токен в кэш.');
            }
        } catch {
            context.logWarn('sendDocument(): не удалось записать токен в кэш.');
        }
    }
    return result.sent;
}
