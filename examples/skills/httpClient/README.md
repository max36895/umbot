# Пример: кастомный HTTP-клиент

Показывает точку расширения `appContext.httpClient`: framework и его `Request`
используют подменённую функцию вместо глобального `fetch`. Это место для retry,
тайм-аутов, tracing, метрик и моков в демо/тестах (готовый opt-in retry — плагин
`outboundRetry` из `umbot/plugins`).

Демо офлайн: для `https://api.example.com/ping` клиент возвращает синтетический
ответ, остальные запросы уходят в настоящий `fetch`.

## Как запустить

Из папки `examples`:

```bash
npm install
npm run build
npm run http-client
```

> Консоль BotTest сама отправляет первое сообщение («Привет»).

Введите в консоли:

- **`запрос`** — в консоли появится строка `[http-client] GET https://api.example.com/ping`,
  затем ответ «Ответ API: {"ok":true,"service":"demo"}»: запрос прошёл через ваш клиент
  из `new Request(ctx.appContext)`;
- **`пока`** — выход.

## Ключевые места

- `appContext.httpClient = async (input, init) => ...` — сигнатура как у `fetch`:
  `(string | URL | Request, RequestInit) => Promise<Response>`;
- ветка с `MOCK_URL` — пример мока для тестов и демо; для остальных URL вызывается
  настоящий `fetch(input, init)` — в проде здесь добавляют retry/tracing;
- `new Request(ctx.appContext).send(url)` — встроенный HTTP-клиент framework'а; адаптеры
  платформ, `getAttachments().download()` и `sendDocument()` идут через тот же `httpClient`;
- `outboundRetry` — готовая обёртка над клиентом: повтор 429 с `Retry-After`, настройка
  в `bot.use(outboundRetry({...}))`; см. `https://www.maxim-m.ru/docs/umbot/v-3.2/guides/http-client`.

Подробности — `https://www.maxim-m.ru/docs/umbot/v-3.2/guides/http-client`; мок внешнего API для вложений — пример `attachments`.
