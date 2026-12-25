# Пример: типизированные ошибки платформ (`BotPlatformError`)

Показывает формат отказов API umbot 3.2: вызывающий код отличает auth, permission,
rate limit, сеть и unsupported **сравнением `kind`**, не разбирая тексты ошибок платформ.
Нативная причина сохраняется (`nativeCode`, `cause`), для rate limit платформа передаёт
паузу повтора (`retryAfterMs`).

Ошибку симулирует демо-адаптер в методе **`send()`** — то есть на проактивной отправке
(`bot.sendTo`), а не в `getContent()`: обычный ответ на входящий запрос не должен падать
из-за текста приветствия. Два способа сборки ошибки видны рядом:

- `new BotPlatformError(msg, { kind: 'network', ... })` — платформа классифицировала отказ сама;
- `platformErrorFromRequest(res, { platform, action })` — общий помощник: 429 → `rate_limit`
  с паузой из `Retry-After`/`retry_after`, 401 → `auth`, 403 → `permission`, 5xx → `server`.

## Как запустить

Из папки `examples`:

```bash
npm install
npm run build
npm run typed-errors
```

> Консоль BotTest сама отправляет первое сообщение («Привет»).

Введите в консоли:

- **`отправь`** — нормальная доставка, возвращается `IMessageRef`;
- **`отправь лимит`** — 429: обработчик читает `kind`, `retryAfterMs` (пауза до повтора)
  и `retryable`;
- **`отправь сеть`** — сетевой сбой: `kind="network"`, повторять имеет смысл (`retryable: true`);
- **`пока`** — выход.

## Ключевые места

- В обработчике — `instanceof BotPlatformError` и ветки по `e.kind`. Повтор выполняет
  вызывающий код: фреймворк не повторяет отправки сам, чтобы не выполнить неидемпотентную
  операцию дважды;
- `DemoPlatform/DemoAdapter.ts` — `send()` бросает ошибку только для `тест лимит`/`тест сеть`,
  `getContent()` формирует обычный ответ и вызывает `checkSendResult` для `IMessageRef`;
- `platformErrorFromRequest` принимает `IRequestSend` (`status: false`, `httpStatus`,
  `errorBody`, `headers` в нижнем регистре) и возвращает `BotPlatformError`;
- Старые `null`/`false`-результаты не заменены исключениями: типизированные ошибки
  добавляются к новым операциям, миграция не требуется.

Подробности — `https://www.maxim-m.ru/docs/umbot/v-3.2/guides/api-reference`, раздел «Ошибки платформ: `BotPlatformError`».
