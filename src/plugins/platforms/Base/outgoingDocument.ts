import { createHash } from 'node:crypto';
import { openAsBlob } from 'node:fs';
import { basename } from 'node:path';
import type { AppContext } from '../../../core/AppContext';
import type { TOutgoingDocument } from '../../../core/interfaces/IOutgoingDocument';
import { DocumentTokens } from '../../../models/DocumentTokens';
import { downloadAttachmentFile } from './attachmentFile';

/** Единый предел буферизации документа перед multipart-загрузкой. */
const MAX_DOCUMENT_BYTES = 50 * 1024 * 1024;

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
        { maxBytes: source.size },
        { redirect: 'error' },
    );
    return data?.length === source.size
        ? new File(
              [new Uint8Array(data)],
              source.filename ?? decodeURIComponent(basename(url.pathname)),
          )
        : null;
}

/** Отправляет документ и сохраняет выданный платформой токен после успеха. */
export async function sendUploadedDocument(
    context: AppContext,
    source: TOutgoingDocument,
    scope: readonly (string | number)[],
    send: (file: File | string) => Promise<{ sent: boolean; token?: string | undefined }>,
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
            const hash = createHash('sha256').update(JSON.stringify([...scope, file.name]));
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
    let token: unknown;
    try {
        token = (await model.selectOne()).data?.token;
    } catch {
        context.logWarn('sendDocument(): не удалось прочитать кэш токенов.');
    }
    if (typeof token === 'string' && token.length > 0) {
        return (await send(token)).sent;
    }
    const result = await send(file);
    if (result.sent && result.token) {
        model.token = result.token;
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
