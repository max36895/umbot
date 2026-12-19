# Пример: вложения и исходящие документы (`getAttachments`, `sendDocument`)

Показывает нормализованные вложения umbot 3.2 на настоящем update Telegram — **без сети**:
HTTP-клиент приложения и транспорт скачивания вложений подменены моками, поэтому `getFile`,
скачивание файла и `sendDocument` проходят офлайн и воспроизводимо.

- **`getAttachments(ctx)`** — дескрипторы вложений текущего запроса (`kind`, `mimeType`,
  `fileName`, `fileSize`, `url`, нативные данные). Файл **не загружен**: `download()` читает
  его лениво, с пределом размера, тайм-аутом и защитой от SSRF;
- **`sendDocument(ctx, file)`** — один обработчик для Telegram, VK, MAX и Viber: `path`,
  `url` + `size` или `buffer` + `filename`; адаптер сам выбирает способ загрузки, а токен
  файла кэшируется в `DocumentTokens` (при подключённой БД).

## Как запустить

Из папки `examples`:

```bash
npm install
npm run build
npm run attachments
```

Демо не читает stdin: оно обрабатывает один update и завершается. В консоли видно:

1. `[mock-api] POST .../getFile` — адаптер узнаёт путь к файлу;
2. `[mock-api] GET .../file/bot***/documents/report.txt` — скачивание (токен замаскирован);
3. `[демо] входящее вложение ...` и `[демо] файл скачан: N байт`;
4. `[mock-api] POST .../sendDocument` и `[демо] sendDocument: доставлено`;
5. `[результат вебхука] ok`.

## Ключевые места

- `bot.addEvent('document', ...)` — событие `document` поддерживают Telegram/VK/MAX/Viber;
  для фото/голоса/video — соответствующие события, `getAttachments` вернёт нужный `kind`;
- `file.download({ maxBytes, timeoutMs })` — `null` при отказе (большой файл, запрещённый
  хост, ошибка сети); причина — в логе;
- `sendDocument(ctx, { buffer, filename, caption })` — голосовые платформы и адаптеры без
  capability бросают `BotUnsupportedError`; Viber принимает только публичный `url` + `size`;
- мок `httpClient` — тот же приём, что в примере `http-client`: в тестах и демо внешние API
  заменяются без monkey-patching; для `getAttachments(...).download()` задан отдельный
  `appContext.attachmentHttpClient`.

Настоящие платформы требуют токены; ограничения и SSRF-политика — `https://www.maxim-m.ru/docs/umbot/v-3.2/guides/platform-integration`
(разделы «Входящие вложения» и «Исходящие документы»).
