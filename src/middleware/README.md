# Middleware: каталог и разработка

Middleware — функции, которые выполняются до бизнес-логики (`BotController.action`). Они решают сквозные задачи:
лимиты запросов, проверку доступа, трассировку, режим обслуживания. Полное описание поведения, порядок вызова и
примеры — в [руководстве по middleware](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/middleware).

```ts
import { Bot } from 'umbot';
import { rateLimiter } from 'umbot/middleware';

const bot = new Bot();
bot.use(rateLimiter(100, 60_000));
```

## Встроенные middleware

Все перечисленные middleware подключаются из `umbot/middleware`.

| Middleware                                                     | Что делает                                                                     | Когда включать                                         | Подробности                                                                                                      |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| `rateLimiter(maxQueueSize, inactivityTimeout, getKey, limit?)` | Ограничивает частоту входящих запросов по лимиту адаптера (или явному `limit`) | Публичный бот без своей защиты от флуда                | [rateLimiter](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/middleware#ограничение-частоты-ratelimiter)         |
| `authGuard(check, options)`                                    | Пускает дальше только тех, кому `check` вернул `true`                          | Белые списки ID, проверка активности пользователя в БД | [authGuard](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/middleware#проверка-доступа-authguard)                |
| `permissionGuard(options)`                                     | Проверяет разрешения для всего запроса                                         | Роли и workspace-политики поверх `authGuard`           | [permissionGuard](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/middleware#права-на-запрос-и-выбранную-команду) |
| `commandPermissionGuard(options)`                              | Проверяет права на выбранную команду через beforeCommand                       | Командные роли и workspace-политики                    | [Политики прав](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/middleware#права-на-запрос-и-выбранную-команду)   |
| `requestId()`                                                  | Присваивает запросу `requestId` для сквозной трассировки                       | Логи, Sentry, корреляция записей                       | [requestId](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/middleware#идентификатор-запроса-requestid)           |
| `maintenance(check, options)`                                  | Пока `check()` возвращает `true`, отвечает «сервис на обслуживании»            | Миграции, переключение версии, отладка зависимости     | [maintenance](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/middleware#режим-обслуживания-maintenance)          |
| `ipFilter(options)`                                            | Фильтрует запросы по IP/CIDR клиента                                           | Ограничение доступа к вебхуку на уровне приложения     | [ipFilter](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/middleware#фильтр-по-ip-ipfilter)                      |

`rateLimiter` дополнительно экспортирует `destroyRateLimiter()` и `RateLimitQueueOverflowError`,
для команд есть `commandPermissionGuard()` и `permissionMap()`, подключаемые
через `bot.beforeCommand(...)`. `maxQueueSize` — очередь ожидания на ключ,
`inactivityTimeout` — через сколько миллисекунд простоя запись лимитера удаляется
из памяти. Подробнее — [права на запрос и команду](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/middleware#права-на-запрос-и-выбранную-команду).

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
[«Как написать своё middleware»](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/middleware#свой-middleware).

## Сторонние middleware

Сторонних middleware, прошедших проверку, пока нет. Пакеты добавляются после проверки
по правилам [реестра экосистемы](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/ecosystem#как-добавить-пакет-в-реестр);
имя пакета — `umbot-<domain>-middleware`, в `peerDependencies` — проверенный диапазон `"umbot": "^3.x"`.
