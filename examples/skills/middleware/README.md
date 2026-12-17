# Пример: встроенные middleware (`authGuard`, `maintenance`, `ipFilter`, `requestId`)

Показывает production-middleware из `umbot/middleware` на одном офлайновом сценарии.
Запросы идут через `webhookEvent`, поэтому IP клиента передаётся явно, а ответ платформы
не требует токенов и сети.

- **`authGuard(check, { deniedText })`** — пустить ли пользователя вообще; `check` получает
  контроллер (`userId`, `userData`). В демо ID задаёт локальный тест. В приложении проверяйте
  права подтверждённого пользователя и учитывайте платформу вместе с его ID. Ошибка в `check` означает отказ.
- **`maintenance(check, { message })`** — пока `check()` возвращает `true`, все запросы
  получают текст обслуживания; флаг можно менять извне (деплой, миграция, cron).
- **`ipFilter({ whitelist | blacklist, deniedText, rejectWithoutIp })`** — фильтр по IP
  клиента; в serverless IP передаётся третьим аргументом `webhookEvent`. Без IP запрос
  пропускается, если не включён `rejectWithoutIp`.
- **`requestId()`** — кладёт уникальный ID в `ctx.platformOptions.requestId` и
  `appContext.lastRequestId` для сквозного трейсинга.

`rateLimiter` и `commandPermissionGuard`/`permissionMap` показаны отдельно: в `umbot-demo`
(rate limiting) и `permissions` (права на команды).

## Как запустить

Из папки `examples`:

```bash
npm install
npm run build
npm run middleware
```

Демо не читает stdin: выполняет четыре независимых сценария и завершается. Ожидаемый вывод:

- `authGuard`: `admin` → `OK`, `guest` → `Нет доступа: authGuard.`;
- `maintenance`: до снятия флага — текст обслуживания, после — `OK`;
- `ipFilter`: `10.1.2.3` → `OK`, `203.0.113.9` → `Forbidden: ipFilter.`;
- `requestId`: два запроса с разными `requestId`.

## Ключевые места

- `bot.use(...)` — порядок регистрации задаёт порядок выполнения; middleware может
  остановить цепочку, не вызывая `next()`;
- `authGuard` проверяет **весь запрос**, `commandPermissionGuard` — конкретную команду;
  для ролей/областей используйте `permissionGuard`/`permissionMap`;
- `ipFilter` читает `ctx.platformOptions.clientIp` (сокет или третий аргумент
  `webhookEvent`), а не `X-Forwarded-For` — его подделывает клиент;
- `maintenance`/`authGuard` можно комбинировать: сначала обслуживание, затем доступ;
- `requestId` хорошо работает вместе с `diagnostics`: `ctx.traceId` переиспользуется.

Справочник — `https://www.maxim-m.ru/docs/umbot/v-3.2/guides/middleware`; все middleware также экспортируются из `umbot/middleware`.
