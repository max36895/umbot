# Middleware в umbot: обработка запроса до команд

`umbot` поддерживает **middleware в стиле `telegraf` и `vk-io`** — функции, которые вызываются **до запуска бизнес-логики** (`BotController.action`).

## Использование

```ts
import { T_ALISA } from 'umbot/plugins';

// Глобальный middleware (для всех платформ)
bot.use(async (ctx, next) => {
    console.log('Запрос:', ctx.appType);
    await next(); // обязательно вызвать next() для продолжения
});

// middleware для конкретной платформы
bot.use(T_ALISA, async (ctx, next) => {
    // requestObject — сырой payload платформы (unknown), нужен каст
    const request = ctx.requestObject as Record<string, unknown> | null;
    const session = request?.session as Record<string, unknown> | undefined;
    if (!session?.user_id) {
        ctx.text = 'Некорректный запрос';
        ctx.isEnd = true;
        // next() не вызывается → action() не запустится
        return;
    }
    await next();
});
```

## ⚠️ Важно

- Middleware получает полный BotController (с text, isEnd, userData и т.д.).
- Если вы не вызовете next(), то action() не будет вызван — это нормально.
- Middleware выполняются строго **до** обработчика (`action()`, команды, шаги): это не «луковица» в стиле Koa.
  Порядок: сначала глобальная цепочка целиком — вместе с кодом после `await next()`, затем платформенная цепочка,
  и только потом обработчик. Пример с глобальным `mw1` (лог до/после `next()`) и платформенным `mw2`:
  порядок `1, 4, 2, 3, action()` — код после `next()` у `mw1` выполняется **до** платформенной цепочки и до
  обработчика. Поэтому после `await next()` ответ (`ctx.text`, кнопки) ещё не сформирован — не читайте его там.
  Ответ целиком доступен в `responseCb` у `bot.start()` / `bot.webhookHandle()` (пример ниже).
- Не увлекайтесь вложенной логикой middleware: каждая «до/после next()» ветка усложняет трассировку. Если middleware
  перестал быть прозрачным (вложенные условия, скрытые состояния) — вынесите логику в плагин или обработчик команды.

## Хуки вокруг всего turn

`next` ограничен middleware: код после `await next()` не видит ни результат handler'а, ни сформированный ответ, ни
сохранение состояния. Для post-processing, аудита, истории сообщений и трассировки есть `bot.onTurn(...)` — хуки с
явными стадиями. Семантика `next` при этом не меняется.

```ts
const off = bot.onTurn({
    beforeTurn: (ctx) => {
        // userData загружены, NLU и middleware ещё не выполнялись
    },
    afterHandler: (ctx) => {
        // handler завершён: ctx.outcome — ok/skipped/error, ctx.error — исключение
    },
    afterResponse: (ctx) => {
        // ответ адаптера сформирован; ctx.content — тело ответа
    },
    afterSave: (ctx) => {
        // состояние запроса сохранено, очередь ещё не освобождена
    },
});
// later: off();
```

| Стадия          | Когда вызывается                             | Что гарантирует                                                                                                                                                                                            |
| --------------- | -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `beforeTurn`    | после загрузки userData, до NLU и middleware | `controller` заполнен данными запроса                                                                                                                                                                      |
| `afterHandler`  | после handler'а, до `getContent()`           | `outcome`: `ok`, `skipped` (middleware без `next()`) или `error`; `error` — исключение handler'а                                                                                                           |
| `afterResponse` | после `getContent()`                         | Ответ сформирован; у Telegram/VK/Viber/MAX сообщение уже отправлено (opt-in `telegram_webhook_reply` у Telegram возвращает его телом вебхука), у Алисы/Маруси/SmartApp — всегда возвращается телом вебхука |
| `afterSave`     | после сохранения userData                    | Итоговый `outcome`; вызывается и при `skipped`/`error`                                                                                                                                                     |

На голосовых платформах `controller.tts` по умолчанию заполняется из итогового (в том числе переведённого) текста
при формировании ответа — уже после `afterHandler`. Поэтому `afterHandler` видит `tts`, только если его задал handler;
TTS, заданный хуком, сохраняется.

Хуки одной стадии вызываются в порядке регистрации. Без зарегистрированных хуков стадии не создают контекст
и не выполняют обход: горячий путь платит только проверкой. Синхронный хук не создаёт промис, асинхронный дожидается
завершения. Ошибка хука логируется и не влияет на ответ; медленный хук задерживает завершение turn, поэтому тяжёлую
работу выносите в фон. `clearUse()` удаляет и хуки.

Состав подписок фиксируется на входе turn: `onTurn`/отписка во время обработки действуют со следующего запроса,
начатый turn завершает стадии прежним набором. Служебное событие без `addEvent` (`eventHandlersOnly`) проходит
сокращённый turn: `beforeTurn → afterHandler(skipped) → afterResponse('ok') → afterSave(skipped)`, без middleware,
очереди и userData. Это позволяет истории сообщений видеть `message_edited`, не читая и не сохраняя userData на
каждое служебное событие.

## Кастомная middleware

Каркас middleware-фабрики с настройками и тестом создаёт `npx umbot add middleware <name>` — файл
`src/middleware/<name>.ts` (подробнее — в [описании CLI](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/cli/README)).

### Пример: логирование всех запросов

```ts
bot.use(async (ctx, next) => {
    console.log(`[${ctx.appType}] Запрос от ${ctx.userId}: ${ctx.userCommand}`);
    await next();
});
```

Ответ в middleware ещё не сформирован (обработчик выполняется после всех middleware). Чтобы залогировать ответ,
используйте `responseCb` встроенного сервера (у `webhookHandle` тот же третий аргумент):

```ts
bot.start('0.0.0.0', 3000, (_req, res, state) => {
    console.log(`Ответ ${state.statusCode}:`, state.body);
    state.defaultSend(res, state);
});
```

### Пример: проверка авторизации

```ts
bot.use(async (ctx, next) => {
    // Пропускаем приветствие и помощь
    if (ctx.messageId === 0 || ctx.userCommand === 'помощь') {
        await next();
        return;
    }

    // Проверяем, авторизован ли пользователь
    if (!ctx.userData?.isAuthorized) {
        ctx.text = 'Для использования бота необходимо авторизоваться.';
        ctx.isEnd = true;
        return; // next() не вызываем — action() не запустится
    }

    await next();
});
```

### Пример: middleware для конкретной платформы

```ts
import { T_TELEGRAM } from 'umbot/plugins';

// Только для Telegram
bot.use(T_TELEGRAM, async (ctx, next) => {
    // ⚠️ payload может быть строкой или объектом — всегда сначала сужайте тип
    const payload = ctx.payload as { command?: string } | null | undefined;
    if (payload?.command === 'cancel') {
        ctx.text = 'Действие отменено.';
        ctx.isEnd = true;
        return;
    }
    await next();
});
```

---

## Встроенная middleware: rateLimiter

Фреймворк поставляется с встроенной middleware для ограничения частоты входящих запросов (`rateLimiter`). Лимит берётся из свойства `limit` адаптера платформы: у Telegram, VK, Viber и MAX он равен 30 req/sec. Исходящие сообщения MAX отдельно ограничиваются очередью API-клиента до 2 сообщений в секунду на диалог. Если свойство `limit` не задано или равно `0`/`null`, rateLimiter пропускает запросы без ограничений.

```ts
import { rateLimiter } from 'umbot/middleware';

bot.use(rateLimiter()); // дефолт: queue=100, idle=60s
// или с кастомными параметрами
bot.use(rateLimiter(200, 120_000)); // queue=200, idle 2 мин
// общий лимит на платформу вместо лимита на пользователя
bot.use(rateLimiter(100, 60_000, (ctx) => ctx.appType ?? ''));
```

**Ключ счётчика (`getKey`, третий параметр).** По умолчанию лимит считается на пару `{platform, userId}`. Если у
платформы нет подписи вебхука или секрет не задан, `userId` задаёт отправитель запроса, и, меняя его, можно обойти
лимит на пользователя. `getKey` задаёт свой ключ (к нему добавляется платформа): `ctx => ctx.appType ?? ''` ограничивает
суммарную нагрузку на платформу. Помните, что лимит берётся из `limit` адаптера: у Алисы, SmartApp и Маруси он не задан,
и middleware их не ограничивает.

**Что делает:**

- Читает `appContext.platforms[platform].limit` (TG/VK/Viber/MAX = 30 по умолчанию; `0`/`null` — без ограничений).
- Поддерживает фиксированное 1-секундное окно per `{platform, userId}`: счётчик запросов сбрасывается каждую секунду.
- При превышении — ставит в очередь (до `maxQueueSize`).
- Переполнение очереди → запрос отклоняется: middleware выставляет `ctx.platformOptions.rateLimitOverflow = true` и
  бросает `RateLimitQueueOverflowError` (экспорт из `umbot/middleware`). Ядро пишет ошибку в лог и не запускает
  обработку команд, платформа получает 200 — повторной доставки не будет. Флаг и класс ошибки позволяют отличить
  отказ по перегрузке от ошибки в бизнес-логике (например, в `responseCb` у `bot.start()`).
- `destroyRateLimiter()` (тоже из `umbot/middleware`) останавливает таймеры очистки и отклоняет ожидающие в очереди
  запросы всех созданных лимитеров — для hot-reload и тестов; при обычном завершении процесса вызывать не нужно,
  таймеры не держат процесс.
- Хранит до 10 000 ключей: новый ключ сверх лимита вытесняет самый давно неактивный (без очереди и идущей
  обработки). Вытеснение и очистка неактивных записей (`inactivityTimeout`) — O(1) на запись: поток запросов с
  новыми `userId` (на Алисе и Марусе его задаёт отправитель) не превращает каждый запрос в обход всех ключей.
- Все таймеры `.unref()` — не блокируют выход процесса.

> **Важно:** rateLimiter ограничивает **входящие** запросы (от платформы к вам), а не **исходящие** API-вызовы (от вас к API платформы).

---

## Встроенные middleware: authGuard

Проверяет, имеет ли пользователь право продолжить диалог. Подлинность доставки проверяйте до запуска
middleware, на входе вебхука. В примерах ниже права выдаются только пользователям Telegram, для которого
настроена проверка секрета. Пара `(платформа, userId)` учитывает, что ID могут совпасть у разных людей
в разных каналах. Для входа без проверки источника используйте подтверждённую учётную запись приложения.

```ts
import { authGuard } from 'umbot/middleware';

const telegramAdminIds = new Set(['12345', '67890']);

bot.use(
    authGuard((ctx) => ctx.appType === 'telegram' && telegramAdminIds.has(String(ctx.userId)), {
        deniedText: 'Команда доступна только администраторам',
    }),
);
```

Вместо списка можно проверять права асинхронно, например через БД приложения:

```ts
bot.use(
    authGuard(async (ctx) => {
        // userRepository — ваш слой доступа к данным; у фреймворка нет
        // встроенной схемы пользователей, только адаптер БД
        if (ctx.appType !== 'telegram') return false;
        const user = await userRepository.findByPlatformId('telegram', ctx.userId);
        return !!user?.isActive;
    }),
);
```

**Поведение:**

- Если `check` вернул `true` — вызывается `next()`.
- Если `false` или `check` выбросил исключение — пользователю отправляется `deniedText`, `next()` НЕ вызывается.
- Ошибки в `check` логируются через `appContext.logError`, но не ломают pipeline.

**Сигнатура**: `authGuard(check, options?)` где `check: (ctx) => boolean | Promise<boolean>`.

---

## Права на запрос и выбранную команду

`permissionGuard(options)` — middleware для всего запроса: `bot.use(permissionGuard(...))`.
Он проверяет доступ до событий, шагов и команд. Например, `required: () => 'workspace:read'`
ограничивает весь запрос. Для авторизации пользователя также есть `authGuard`.

`commandPermissionGuard(options)` подключается через `bot.beforeCommand(...)` и получает имя
фактически выбранной команды. Проверка закрывает callback и последующий `controller.action()`.
Аргументы, текст перед слотом, регулярки, callback-действия и кастомный резолвер не обходят политику.
Она не защищает отдельные событийные обработчики, шаги или произвольную логику middleware.

```ts
import { commandPermissionGuard, permissionMap } from 'umbot/middleware';

const off = bot.beforeCommand(
    commandPermissionGuard({
        // Вход проверяет секрет вебхука Telegram. Роли берутся из БД приложения.
        getPermissions: (ctx) =>
            ctx.appType === 'telegram' ? rolesOf('telegram', ctx.userId) : [],
        required: permissionMap({
            stats: 'stats:read',
            billing: ['billing:read', 'billing:write'],
            admin: 'admin',
        }),
        deniedText: 'Эта команда доступна не всем.',
    }),
);
```

Обе фабрики принимают `IPermissionGuardOptions`:

- `getPermissions(ctx)` возвращает `string[]` или `Promise<string[]>`;
- `required(ctx, commandName?)` возвращает разрешение, список обязательных разрешений либо
  `null`/`undefined`/пустой список. Может вернуть промис. Без требований источник прав не вызывается;
- `deniedText` по умолчанию `'Недостаточно прав.'`.

Все требуемые разрешения должны быть выданы. Неверный результат источника прав, исключение
или отказ промиса запрещают выполнение и логируются. Роли берите из доверенного источника;
payload запроса не является доказательством прав. Область можно включить в имя разрешения:
`'ws-a:admin'` и `'ws-b:admin'` — разные права.

`permissionMap(map)` ищет требования по выбранному имени, а не по тексту. Команда без записи
в карте не ограничивается. При первом обращении для каждого приложения карта проверяется на
неизвестные имена; регулярки и подстроки не вызывают предупреждений.

`permissionMap` применяется на стадии `beforeCommand`, где известно имя команды.
Вызов без выбранного имени считается ошибкой настройки и запрещает выполнение.

## Проверки перед командами: beforeCommand

`bot.beforeCommand(check, platform?)` регистрирует `(controller, commandName) => boolean | Promise<boolean>`
и возвращает идемпотентную отписку. Необязательный `platform` ограничивает подписку одной платформой.
Механизм подходит для прав, доступности функций и лимитов по выбранной команде.

- Проверки вызываются по порядку; только `true` разрешает продолжение. Первый отказ завершает цепочку.
- Отказ останавливает callback и `action()`, не запускает другую команду, интент или fallback.
  Если ответ не задан, используется `'Команда недоступна.'`.
- Ошибка проверки также запрещает выполнение; без своего ответа пользователь получает
  `'Не удалось проверить возможность выполнения команды.'`.
- Проверяются зарегистрированные команды, включая fallback, welcome/help и `addAction`.
  Незарегистрированные интенты, шаги и события к этой стадии не относятся.
- Поиск выполняется один раз. После ожидания проверки запускается тот же выбранный callback,
  даже если проверка изменила текст или реестр.
- Состав проверок фиксируется в начале цепочки. Отписки и добавления во время ожидания
  применяются к следующей команде; `clearUse()` очищает подписки для новых запусков.
- Синхронный путь не создаёт промисов; асинхронные проверки ожидаются последовательно.
  Внешний I/O внутри проверки должен иметь собственный таймаут, как и в middleware.
- При отказе хуки `afterHandler`/`afterSave` получают `outcome: 'skipped'`.

`onTurn` остаётся механизмом наблюдения: его ошибки не блокируют обработку. Проверки доступа
регистрируйте через `beforeCommand` или обычный middleware в зависимости от области политики.

---

## Встроенные middleware: requestId

Присваивает каждому входящему запросу уникальный `requestId` — полезно для сквозного трейсинга логов.

```ts
import { requestId } from 'umbot/middleware';

bot.use(requestId());

// В других middleware или командах:
// ⚠️ addCommand требует непустые слоты (кроме welcome/help — для них есть дефолтные).
// Команда с пустым массивом слотов просто не зарегистрируется.
bot.addCommand('debug', ['debug'], (_, ctx) => {
    console.log('request id:', ctx.platformOptions.requestId);
});
```

**Что делает:**

- Присваивает `ctx.platformOptions.requestId = crypto.randomUUID()` (или fallback на timestamp+random для старых рантаймов).
- Сохраняет тот же id в `bot.getAppContext().lastRequestId` — последний выданный ID доступен и вне обработки запроса (для логов без доступа к `ctx`).
- Все логи для одного запроса теперь можно связать через общий ID.

---

## Встроенные middleware: maintenance

Возвращает "сервис на техобслуживании", пока `check()` возвращает `true`.

```ts
import { maintenance } from 'umbot/middleware';

let isDown = false;

// В админ-команде можно менять isDown
bot.addCommand('admin_maintenance', ['включить обслуживание'], (_, ctx) => {
    isDown = true;
    ctx.text = 'Maintenance mode ON';
});

bot.use(
    maintenance(() => isDown, {
        message: 'Бот обновляется. Попробуйте через 5 минут.',
    }),
);
```

**Поведение:**

- Если `check()` возвращает `false` — запрос идёт дальше нормально.
- Если `true` — пользователю отправляется `message`, `next()` не вызывается.
- Если `check()` выбрасывает исключение — запрос **пропускается** (защита от аварийного отключения сервиса).
- Поддерживается и синхронная, и асинхронная функция `check`.

---

## Встроенные middleware: ipFilter

Фильтрует входящие запросы по IP клиента.

```ts
import { ipFilter } from 'umbot/middleware';

// Только доверенные сети (например, диапазоны IP платформы)
bot.use(
    ipFilter({
        whitelist: ['203.0.113.0/24', '198.51.100.0/24'],
        deniedText: 'Forbidden',
        rejectWithoutIp: true, // запрос с неизвестным IP клиента тоже отклоняется
    }),
);

// Или blacklist (запретить спам-диапазоны)
bot.use(
    ipFilter({
        blacklist: ['203.0.113.42', '198.51.100.0/24'],
    }),
);
```

**Поведение:**

- Поддерживает как прямые IP (`'192.168.1.10'`), так и CIDR (`'10.0.0.0/8'`).
- **Whitelist работает по fail-closed:** если `whitelist` задан (в том числе пустым массивом), запросы проходят только с совпавших IP.
  Пустой массив — это настроенный фильтр, а не его отсутствие: все запросы блокируются. Если ни одна запись
  whitelist не является валидным CIDR (опечатка во всех записях), фильтр тоже блокирует все запросы
  и пишет предупреждение — ошибка конфигурации не должна молча открывать доступ.
- IPv4-mapped адреса (`::ffff:127.0.0.1`) проверяются по IPv4-правилам. IPv4-compatible клиенты
  (`::127.0.0.1`) проверяются по IPv6-правилам и по правилам для вложенного IPv4-адреса.
  `::`, `::1` и адреса в других IPv6-префиксах, например `64:ff9b::/96`, проверяются по IPv6-правилам.
- IP берётся из `ctx.platformOptions.clientIp`. В `bot.start()`/`webhookHandle()` фреймворк заполняет его из
  `req.socket.remoteAddress`; в serverless его нужно передать третьим аргументом:
  `bot.webhookEvent(body, headers, clientIp)`. Обработчик Yandex Cloud Functions, сгенерированный CLI
  (`create from-flow --usecloud`), передаёт `event.requestContext.identity.sourceIp`.
- **Неизвестный IP** (`bot.run()`/`BotTest`, `webhookEvent()` без `clientIp`): по умолчанию запрос пропускается без
  фильтрации (одно предупреждение в лог), чтобы бот не ломался в dev/test окружении. Опция `rejectWithoutIp: true`
  отклоняет такие запросы — включайте её в продакшене вместе с `whitelist`, иначе забытый `clientIp` молча отключает
  фильтр. У long polling (`bot.startPolling()`) IP клиента нет вовсе: с `rejectWithoutIp: true` отклоняются все
  обновления, а сам фильтр для polling не нужен.
- За reverse proxy все запросы приходят с IP прокси: `X-Forwarded-For` не используется, потому что клиент может его
  подделать. За прокси ограничивайте доступ на уровне самого прокси.

⚠️ **Важно**: ipFilter НЕ заменяет реальную защиту через reverse proxy / фаервол. Это дополнительный уровень.

---

## Как написать своё middleware (Best Practice)

```ts
import { MiddlewareNext, BotController } from 'umbot';

export function myMiddleware(options: { skip?: boolean } = {}) {
    return async (ctx: BotController, next: MiddlewareNext): Promise<void> => {
        try {
            // ваша логика ДО обработки запроса
        } catch (e) {
            ctx.appContext.logError('myMiddleware error', { error: e });
            // Решите: скрыть ошибку (continue) или блокировать (return без next)
        }
        await next(); // обязательно, чтобы дальше шла обработка командами/шагами
        // ваша логика ПОСЛЕ обработки (например, замеры времени, логирование ответа)
    };
}
```

**Правила:**

1. **Всегда** вызывайте `next()` или осознанно завершайте ответ через `ctx.text = ...` (без `next()`).
2. **Всегда** оборачивайте рисковые операции в try/catch: необработанное исключение ядро запишет в лог и ответит
   платформе 200, но команды не выполнятся и пользователь останется без ответа.
3. Middleware вызываются в порядке регистрации (`bot.use(mw1); bot.use(mw2);` → сначала mw1).
4. Если middleware платформо-специфично — используйте `bot.use(T_TELEGRAM, mw)`.

### requestId и диагностика

При явно включённой диагностике `requestId()` переиспользует `ctx.traceId`.
`appContext.lastRequestId` — последний выданный ID, для текущего запроса используйте
`ctx.traceId` / `ctx.platformOptions.requestId`. Подписки и режимы — [Диагностика](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/diagnostics).

Служебные события с `eventHandlersOnly` проходят через подписчиков `onTurn`, даже если
для события нет `addEvent`. Команды, fallback, middleware и сохранение userData для таких
событий не выполняются: подписчики получают сокращённый turn (см. «Хуки вокруг всего turn»).
