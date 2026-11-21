# Пример: типизированные ошибки платформ (`BotPlatformError`)

Показывает новый формат отказов API umbot 3.2: вызывающий код отличает auth, permission,
rate limit, сеть и unsupported **сравнением `kind`**, не разбирая тексты ошибок платформ.
Нативная причина сохраняется (`nativeCode`, `cause`), для rate limit платформа передаёт
паузу повтора (`retryAfterMs`).

## Как запустить

Из папки `examples`:

```bash
npm install
npm run build
npm run typed-errors
```

> Консоль BotTest сама отправляет первое сообщение («Привет») — оно отвечает welcome-интентом.
> Далее вводите шаги из сценария.

Введите в консоли:

- **`отправь`** — нормальная доставка, возвращается `IMessageRef`;
- **`отправь лимит`** — платформа отказала с rate limit: обработчик читает `kind`, `retryAfterMs`
  (пауза до повтора) и `retryable`;
- **`отправь сеть`** — сетевой сбой: `kind="network"`, повторять имеет смысл (`retryable: true`);
- **`пока`** — выход.

## Ключевые места

- В обработчике — `instanceof BotPlatformError` и ветки по `e.kind`. Повтор выполняет
  вызывающий код: фреймворк не повторяет отправки сам, чтобы не выполнить неидемпотентную
  операцию дважды.
- В адаптере (`DemoPlatform/DemoAdapter.ts`) — сборка ошибки: для платформ с кодами
  в теле ответа (Slack, WeChat) — `new BotPlatformError(msg, { kind, platform, action,
nativeCode, cause })`; для обычных HTTP-отказов — помощник `platformErrorFromRequest(res,
{ platform, action })` (классифицирует по статусу: 401 → `auth`, 403 → `permission`,
  429 → `rate_limit` с `retry_after` из тела, 4xx → `bad_request`, 5xx → `server`,
  нет ответа → `network`).
- Старые `null`/`false`-результаты не заменены исключениями: типизированные ошибки
  добавляются к новым операциям, миграция не требуется.
