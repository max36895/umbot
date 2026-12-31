import { Bot } from 'umbot';
import { getAttachments, sendDocument, TelegramAdapter } from 'umbot/plugins';

/**
 * Демонстрация вложений без сети: «Telegram API» подменён функциями
 * `appContext.httpClient` и `appContext.attachmentHttpClient`, поэтому getFile,
 * скачивание и sendDocument работают офлайн и детерминированно.
 *
 * Вход — настоящий update Telegram (документ); ответ — тот же файл,
 * отправленный обратно через sendDocument.
 */
const fileBytes = Buffer.from('Демо-документ: привет из umbot');

const bot = new Bot();
bot.use(new TelegramAdapter());
bot.setAppConfig({
    json: './data',
    error_log: './logs',
    tokens: {
        telegram: {
            token: '123:demo',
        },
    },
});

const json = (body: unknown): Response =>
    new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
    });

bot.getAppContext().httpClient = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    // В лог — без токена: ссылки Telegram содержат /bot<токен>/метод.
    console.log(`[mock-api] ${init?.method ?? 'GET'} ${url.replace(/\/bot[^/]+/, '/bot***')}`);
    if (url.includes('/getFile')) {
        return json({
            ok: true,
            result: { file_path: 'documents/report.txt', file_size: fileBytes.length },
        });
    }
    if (url.includes('/sendDocument')) {
        return json({ ok: true, result: { message_id: 99, document: { file_id: 'demo-doc' } } });
    }
    return json({ ok: true, result: {} });
};

// Скачивание вложений идёт отдельным транспортом, мимо httpClient.
bot.getAppContext().attachmentHttpClient = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    console.log(`[mock-api] GET ${url.replace(/\/bot[^/]+/, '/bot***')}`);
    if (url.includes('/file/bot')) {
        return new Response(fileBytes, { status: 200 });
    }
    return new Response('', { status: 404 });
};

/**
 * Входящий документ: `getAttachments` отдаёт нормализованный дескриптор,
 * файл скачивается лениво через `download()` — большие вложения не
 * загружаются, если обработчик к ним не обратился.
 */
bot.addEvent('document', async (ctx) => {
    const [file] = getAttachments(ctx);
    if (!file) {
        ctx.text = 'Вложение не распознано.';
        return;
    }
    console.log(
        `[демо] входящее вложение: kind=${file.kind}, имя=${String(file.fileName)}, ` +
            `mime=${String(file.mimeType)}, размер=${String(file.fileSize)} байт`,
    );
    const bytes = await file.download({ maxBytes: 1024 * 1024 });
    if (!bytes) {
        ctx.text = 'Не удалось скачать файл (причина в логе).';
        return;
    }
    console.log(`[демо] файл скачан: ${bytes.length} байт`);

    // Один обработчик — любая платформа со capability документов:
    // адаптер сам выбирает загрузку/публичный URL и кэширует токен.
    const sent = await sendDocument(ctx, {
        buffer: bytes,
        filename: file.fileName ?? 'file.txt',
        caption: 'Возвращаю ваш файл.',
        // cache: false — если повторная отправка не должна переиспользовать токен.
    });
    console.log(`[демо] sendDocument: ${sent ? 'доставлено' : 'платформа отказала'}`);
    // Ответ уже отправлен документом — обычный текст не нужен.
    ctx.text = '';
    ctx.skipAutoReply = true;
});

bot.addCommand('привет', ['привет'], (_, ctx) => {
    ctx.text = 'Пришлите документ — я верну его обратно.';
});

const update = {
    update_id: 1,
    message: {
        message_id: 10,
        from: { id: 42, is_bot: false, first_name: 'Иван' },
        chat: { id: 42, type: 'private' },
        date: Math.floor(Date.now() / 1000),
        document: {
            file_id: 'demo-file-id',
            file_unique_id: 'unique-1',
            file_name: 'report.txt',
            mime_type: 'text/plain',
            file_size: fileBytes.length,
        },
    },
};

bot.run('telegram', JSON.stringify(update))
    .then((result) => {
        console.log('[результат вебхука]', result);
    })
    .catch((error: unknown) => {
        console.error('[ошибка]', error);
        process.exitCode = 1;
    });
