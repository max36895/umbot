# Middleware: каталог и разработка

Middleware — функции, которые выполняются до бизнес-логики (`BotController.action`). Они решают сквозные задачи:
лимиты запросов, проверку доступа, трассировку, режим обслуживания. Полное описание поведения, порядок вызова и
примеры — в [руководстве по middleware](../docs/middleware.md).

```ts
import { rateLimiter } from 'umbot/middleware';

bot.use(rateLimiter(100, 60_000));
```

## Встроенные middleware

Подключаются из `umbot/middleware`. Таблица будет дополняться по мере появления новых встроенных и сторонних
реализаций.

| Middleware                         | Что делает                                                          | Когда включать                                         | Подробности                                                                    |
| ---------------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------ |
| `rateLimiter(queue, idle, getKey)` | Ограничивает частоту входящих запросов по лимиту адаптера платформы | Публичный бот без своей защиты от флуда                | [rateLimiter](../docs/middleware.md#встроенная-middleware-ratelimiter)         |
| `authGuard(check, options)`        | Пускает дальше только тех, кому `check` вернул `true`               | Белые списки ID, проверка активности пользователя в БД | [authGuard](../docs/middleware.md#встроенные-middleware-authguard)             |
| `permissionGuard(options)`         | Сравнивает требуемые разрешения команды с выданными                 | Роли и workspace-политики поверх `authGuard`           | [permissionGuard](../docs/middleware.md#встроенные-middleware-permissionguard) |
| `requestId()`                      | Присваивает запросу `requestId` для сквозной трассировки            | Логи, Sentry, корреляция записей                       | [requestId](../docs/middleware.md#встроенные-middleware-requestid)             |
| `maintenance(check, options)`      | Пока `check()` возвращает `true`, отвечает «сервис на обслуживании» | Миграции, переключение версии, отладка зависимости     | [maintenance](../docs/middleware.md#встроенные-middleware-maintenance)         |
| `ipFilter(options)`                | Фильтрует запросы по IP/CIDR клиента                                | Ограничение доступа к вебхуку на уровне приложения     | [ipFilter](../docs/middleware.md#встроенные-middleware-ipfilter)               |

`rateLimiter` дополнительно экспортирует `destroyRateLimiter()` и `RateLimitQueueOverflowError`,
`permissionGuard` — `permissionMap()`.

## Своё middleware

Каркас с фабрикой, типами и тестом создаёт CLI:

```bash
npx umbot add middleware myMiddleware
```

Минимальная форма — фабрика, возвращающая функцию `(ctx, next)`:

```ts
import type { BotController, MiddlewareNext } from 'umbot';

export function myMiddleware(options: { skip?: boolean } = {}) {
    return async (ctx: BotController, next: MiddlewareNext): Promise<void> => {
        if (!options.skip) {
            // логика до обработчика
        }
        await next(); // без next() команды и шаги не выполнятся
    };
}
```

Правила и подводные камни (порядок цепочек, `try/catch`, платформенные middleware) — в разделе
[«Как написать своё middleware»](../docs/middleware.md#как-написать-своё-middleware-best-practice).
Скилл для ИИ-агентов — [umbot-add-middleware](../../.agents/skills/umbot-add-middleware/SKILL.md).

## Сторонние middleware

Таблица дополняемая: сторонние пакеты попадают в неё после проверки по правилам
[реестра экосистемы](../docs/ecosystem.md#как-добавить-пакет-в-реестр). Имя пакета — `umbot-<domain>-middleware`,
в `peerDependencies` — проверенный диапазон `"umbot": "^3.x"`.

| Пакет | Что делает | Версия | umbot | Проверено |
| ----- | ---------- | ------ | ----- | --------- |
| —     | —          | —      | —     | —         |
