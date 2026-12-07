# Создание адаптера платформы (Platform Adapter)

Адаптер платформы — это мост между сырым JSON/XML запросом от внешней платформы и унифицированным контроллером
`BotController`. Ваша задача: распарсить входящие данные, наполнить контроллер, обработать UI-компоненты (кнопки,
картинки, звуки) и сформировать ответ строго по контракту конкретной платформы.

> Начать удобнее с каркаса: `npx umbot add platform <Name>` в корне проекта создаёт
> `src/platforms/<Name>Adapter.ts` и тест к нему. Каркас компилируется и проходит тест сразу, места под API платформы
> отмечены `TODO` (подробнее — в [описании CLI](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/cli/README)).

Перед публикацией адаптер прогоняется через [conformance kit](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/testing#conformance-kit-внешнего-адаптера-32).
Готовые встроенные и сторонние адаптеры перечислены в [реестре экосистемы](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/ecosystem).

Адаптер наследуется от базового класса `BasePlatformAdapter<TQuery>` из `umbot/plugins` (в исходниках фреймворка
класс называется `BasePlatform` — `BasePlatformAdapter` это его публичный алиас при реэкспорте). Для примеров ниже
подключите всё необходимое одним блоком:

```ts
import { BasePlatformAdapter, TContent } from 'umbot/plugins';
import { BotController, Text } from 'umbot'; // BotController и Text экспортируются из корня 'umbot'
```

## Контракт адаптера: что обязательно, а что опционально

Контракт описан интерфейсом `IPlatformAdapter` (экспортируется из `umbot`). Базовый класс закрывает
большую часть контракта рабочими реализациями: обязательных членов всего четыре, остальные
переопределяются по мере надобности.

| Член контракта                                             | Обязателен           | Поведение по умолчанию                                                         | Назначение                                                                                                                  |
| ---------------------------------------------------------- | -------------------- | ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| `platformName`                                             | **да**               | `'unknown'`                                                                    | Идентификатор платформы: ядро регистрирует адаптер в `appContext.platforms` и сопоставляет с `controller.appType`           |
| `isPlatformOnQuery(query, headers?)`                       | **да** (абстрактный) | —                                                                              | «Этот запрос мой?»                                                                                                          |
| `setQueryData(query, controller)`                          | **да** (абстрактный) | —                                                                              | Разбор входящего запроса и заполнение контроллера                                                                           |
| `getContent(controller, stateData?)`                       | **да** (абстрактный) | —                                                                              | Сборка ответа в формате платформы                                                                                           |
| `isVoice`                                                  | нет                  | `true`                                                                         | Голосовая ли платформа. **Чат-платформа обязана выставить `false`**                                                         |
| `supportedEvents`                                          | нет                  | `['message']`                                                                  | События, которые адаптер выставляет в `controller.eventType` (см. «События платформы»)                                      |
| `_knownPlatformOptions` (protected, только `BasePlatform`) | нет                  | не задан                                                                       | Известные ключи опций адаптера: неизвестный ключ при `init()` даёт warning (см. «Опции адаптера»)                           |
| `getAttachments(controller)`                               | нет                  | отсутствует                                                                    | Нормализованные входящие вложения по запросу обработчика                                                                    |
| `createApi(controller)`                                    | нет                  | `null`                                                                         | Фасад `controller.api` (см. «API-фасад платформы»)                                                                          |
| `signatureName`                                            | нет                  | не задан                                                                       | Имя HTTP-заголовка, в котором платформа передаёт подпись вебхука                                                            |
| `isCorrectQuery(query, headers?, parsedQuery?)`            | нет                  | HMAC SHA256 по `signatureName` и токену                                        | Проверка подлинности запроса; `parsedQuery` — тело, уже разобранное фреймворком                                             |
| `isSignatureCheckEnabled()`                                | нет                  | `true`, если заданы токен и `signatureName`                                    | Сообщает ядру, защищён ли вебхук: по нему `bot.start()` предупреждает о незащищённой точке входа                            |
| `isSignatureSupported()`                                   | нет                  | `true`, если задан `signatureName` или переопределён `isSignatureCheckEnabled` | Есть ли у платформы механизм подписи вебхука; платформы без него не попадают в предупреждение при старте                    |
| `getDeliveryId(query)`                                     | нет                  | не задан (дедупликации нет)                                                    | ID доставки вебхука для дедупликации повторов (см. «Дедупликация повторных доставок»)                                       |
| `getResponseTimeout()`                                     | нет                  | `null` (срока нет)                                                             | Сколько платформа ждёт ответа, мс (см. «Срок ответа платформы»)                                                             |
| `getUpdates(signal)`                                       | нет                  | не задан (polling недоступен)                                                  | Один запрос long polling за новыми обновлениями (см. «Long polling»)                                                        |
| `limit`                                                    | нет                  | `null`                                                                         | Лимит запросов/сек для middleware `rateLimiter`                                                                             |
| `isLocalStorage` / `getLocalStorage` / `setLocalStorage`   | нет                  | `false` / `null` / пусто                                                       | Хранилище состояния на стороне платформы                                                                                    |
| `getQueryExample(query, userId, count, state)`             | нет                  | generic-заглушка                                                               | Пример запроса платформы для `BotTest`                                                                                      |
| `getRatingContext(controller)`                             | нет                  | вызывает `getContent`                                                          | Ответ на запрос оценки приложения                                                                                           |
| `send(userId, controllerOrText)`                           | нет                  | собирает контроллер и вызывает `getContent`                                    | Активные рассылки через `bot.send()`                                                                                        |
| `getSentMessageId(result)`                                 | нет                  | не задан (refs недоступны)                                                     | Идентификатор отправленного сообщения из ответа API — источник `IMessageRef` для `bot.sendTo()` (см. «Адресация сообщений») |
| `getSentMessageRef(result, destination)`                   | нет                  | не задан (адрес из `sendTo()`)                                                 | Уточняет фактический адрес доставки (`chatId`/`threadId`) — для адаптеров, которые резолвят DM/канал при отправке           |
| `editMessage(ref, controller)`                             | нет                  | не задан (операция бросает `BotUnsupportedError`)                              | Редактирование доставленного сообщения — `bot.editMessage()`                                                                |
| `deleteMessage(ref)`                                       | нет                  | не задан (операция бросает `BotUnsupportedError`)                              | Удаление доставленного сообщения — `bot.deleteMessage()`                                                                    |
| `sendTyping(controller)`                                   | нет                  | `false` (BasePlatform)                                                         | Индикатор «печатает» в чате — `bot.typing()` и «печатает» в `bot.streaming()`                                               |
| `sendEphemeral(userId, controllerOrText)`                  | нет                  | не задан (`bot.ephemeral()` бросает `BotUnsupportedError`)                     | Скрытое (ephemeral) сообщение, видимое только получателю; флаг `platformOptions.ephemeral` в `getContent`                   |
| `getBusyResponse()`                                        | нет                  | `'ok'` (BasePlatform)                                                          | Тело подтверждения для необработанного запроса при `turnConcurrency: 'drop'`/`'latest'`                                     |
| `soundProcessing(controller)`                              | нет                  | пусто                                                                          | Дополнительная обработка озвучки                                                                                            |
| `init(appContext)`                                         | нет                  | регистрация в `appContext.platforms`                                           | Инициализация адаптера                                                                                                      |

Минимальный каркас адаптера чат-платформы выглядит так — дальше по документу каждый метод разбирается
подробно:

```ts
import { BasePlatformAdapter } from 'umbot/plugins';
import { BotController, TEventType } from 'umbot';

interface IMyQuery {
    update_id?: number;
    user_id?: string;
    text?: string;
}

export class MyPlatformAdapter extends BasePlatformAdapter<IMyQuery> {
    platformName = 'my_platform';
    isVoice = false; // чат-платформа: ответ уходит через API, а не телом вебхука
    limit = 30; // лимит платформы, запросов/сек (использует middleware rateLimiter)
    supportedEvents: readonly TEventType[] = ['message', 'photo', 'callback'];

    isPlatformOnQuery(query: IMyQuery): boolean {
        return typeof query?.update_id === 'number';
    }

    setQueryData(query: IMyQuery, controller: BotController): boolean {
        controller.appType = this.platformName;
        controller.userId = query.user_id ?? '';
        controller.originalUserCommand = query.text ?? '';
        controller.userCommand = controller.originalUserCommand.toLowerCase().trim();
        return true;
    }

    async getContent(controller: BotController): Promise<string> {
        // отправка ответа через API платформы — см. «Формирование ответа»
        await Promise.resolve(controller.text);
        return 'ok';
    }
}
```

### Голосовая платформа или чат (`isVoice`)

Флаг `isVoice` базового класса равен `true` — базовая реализация рассчитана на голосовую платформу.
Мессенджеру обязательно выставьте `false`, иначе:

- ядро будет копировать `controller.text` в `controller.tts`, когда `tts` не задан явно (для чата это
  лишняя озвучка и лишние запросы к синтезу речи);
- `BotTest` станет искать ответ в теле вебхука (`response.text` / `response.tts`) вместо
  `controller.text` — консольное тестирование покажет «пусто».

## Инициализация и идентификация платформы

Когда на сервер приходит запрос, фреймворк перебирает все подключенные адаптеры и спрашивает: «Это твой запрос?».

### Определение платформы (isPlatformOnQuery)

Вы должны реализовать метод, который по заголовкам или по телу запроса понимает, относится ли он к вашей платформе.

**Пример**: Платформа WeChat отправляет специфичный заголовок x-wechat-signature и XML в теле. Telegram отправляет
заголовок x-telegram-bot-api-secret-token.

```ts
isPlatformOnQuery(query: unknown, headers?: Record<string, unknown>): boolean {
    const q = query as Record<string, unknown>;
    // 1. Проверяем заголовки (самый надежный способ)
    if (headers?.['x-wechat-signature']) return true;

    // 2. Фолбэк: проверяем уникальные поля в теле запроса
    return !!(q.xml_msg || q.specific_wechat_field);
}
```

### Проверка безопасности

Если платформа требует проверки подписи (токена), переопределяйте этот метод. По умолчанию `BasePlatformAdapter` умеет
проверять HMAC SHA256, **но только если оба параметра заданы**:

- `signatureName` — имя поля в заголовке запроса
- `token` — секретный токен в конфигурации

Если хотя бы один из параметров не задан, `isCorrectQuery()` вернет `true` (проверка будет пропущена).

Если стандартной проверки недостаточно (например, платформа использует Ed25519 вместо HMAC SHA256), переопределите метод
`isCorrectQuery` и реализуйте свою логику валидации.

`webhookHandle` и `webhookEvent` передают первым аргументом сырое тело строкой (от него считается HMAC), а третьим —
то же тело, уже разобранное из JSON (`parsedQuery`). Если подпись лежит в теле запроса (как секрет у VK), берите её из
`parsedQuery`: повторный `JSON.parse` тела на каждом запросе — лишние микросекунды.

```ts
import { timingSafeEqual } from 'node:crypto';

// ...внутри класса адаптера
isCorrectQuery(query: string | IMyQuery, headers?: Record<string, unknown>, parsedQuery?: unknown): boolean {
    const body = (parsedQuery ?? (typeof query === 'string' ? JSON.parse(query) : query)) as IMyQuery;
    const got = Buffer.from(String(body.secret ?? ''));
    const expected = Buffer.from(this.secret);
    // Сравнение за постоянное время: обычное === по времени ответа выдаёт, сколько символов секрета совпало
    return got.length === expected.length && timingSafeEqual(got, expected);
}
```

**Примечание:** Если вы получаете ошибки при проверке подписи, убедитесь, что:

1. Поле `signatureName` установлено в классе адаптера
2. Токен зарегистрирован в `appContext.appConfig.tokens[this.platformName].token`

Имя заголовка задавайте независимо от наличия секрета в `init()`: приложение может вызвать
`setAppConfig({ env: './.env' })` после `use()`. Решение о проверке принимайте по текущей
конфигурации в `isCorrectQuery()` и `isSignatureCheckEnabled()`, как в адаптерах Telegram и MAX.

### Отчёт о защищённости вебхука (`isSignatureCheckEnabled`)

При `bot.start()` ядро обходит подключённые адаптеры и предупреждает в лог, если вебхук принимает
запросы платформы без проверки подлинности. Спрашивает оно сам адаптер — методом
`isSignatureCheckEnabled()`. Базовая реализация возвращает `true`, только когда заданы и
`signatureName`, и токен платформы.

Переопределяйте метод, если подлинность проверяется не HMAC-схемой по заголовку. Так делает VK:
секрет приходит полем в теле запроса, `signatureName` у платформы нет.

```ts
// Метод адаптера
isSignatureCheckEnabled(): boolean {
    // секрет приходит в теле запроса, а не в заголовке
    return Boolean(this.appContext?.appConfig.tokens[this.platformName]?.secret_key);
}
```

Метод отвечает на вопрос «защищён ли вебхук в текущей конфигурации» — возвращайте реальное
положение дел.

Предупреждение выводится только для платформ, у которых подпись вообще есть: ядро спрашивает
`isSignatureSupported()`. `BasePlatform` отвечает `true`, если задан `signatureName` или переопределён
`isSignatureCheckEnabled()` (как у VK), поэтому переопределять его нужно, только если эвристика не подходит.
Если у платформы подписи нет по построению (как у Алисы, SmartApp и Маруси), совет «задайте секрет» был бы
невыполним — защищать такой вебхук нужно на других уровнях (middleware `ipFilter`, секрет в пути URL,
проверки в бизнес-логике).

Вне режима `dev` и без своего логгера предупреждения при старте дублируются в stderr (`logWarn(msg, meta, { stderr: true })`):
файл `warn.log` в контейнере никто не читает.

### Дедупликация повторных доставок (`getDeliveryId`)

Мессенджеры повторяют доставку вебхука, если не получили ответ 2xx вовремя. Реализуйте
`getDeliveryId(query)`, и ядро будет помнить принятые доставки (час, до 10 000 в памяти процесса) и отвечать
на повтор `200 ok` без повторного запуска логики. Проверка идёт после `isCorrectQuery`. Если подпись вебхука включена
(`isSignatureCheckEnabled()` возвращает `true`), ключ — сам ID: подделать запрос нельзя. Без подписи ключ — хэш тела
запроса, поэтому поддельный запрос с угаданным ID не заблокирует настоящий.

Повтор часто приходит, пока исходный запрос ещё обрабатывается (платформа не дождалась ответа). Такой повтор ждёт
исхода исходного запроса или явно разрешённого раннего ack:

- исходный обработан — повтор получает сохранённый ack (включая заголовки), иначе `200 ok`;
- исходный упал — один ожидающий повтор берёт обработку на себя, остальные ждут его;
- исходный ещё выполняется и ack не разрешён — повтор продолжает ждать; успешного ответа по таймеру нет;
- клиент отключился — его ожидание освобождается, исходный handler продолжает работу.

```ts
getDeliveryId(query: IMyUpdate): string | null {
    return query.update_id === undefined ? null : String(query.update_id);
}
```

Правила:

- ID должен быть одинаковым у повторов одной доставки и разным у разных событий. Если платформа не даёт ID,
  соберите его из типа события, времени и идентификатора объекта (так делает MAX: `mid` одного сообщения
  приходит и в `message_created`, и в `message_edited`).
- Возвращайте `null` для событий, ответ на которые несёт содержимое (строка подтверждения VK, приветствие
  Viber, ответ телом вебхука у Telegram в режиме `telegram_webhook_reply`): повтор получит пустой `ok`.
- Голосовым платформам (ответ всегда телом вебхука) метод не нужен.
- Дедупликация по умолчанию живёт в памяти процесса (`IDeliveryDedup`). Для нескольких реплик
  или serverless подключите внешнюю реализацию через `bot.setCoordination` — иначе повтор,
  пришедший на другую реплику, запустит логику заново. Топология и требования к провайдеру —
  в разделе «Несколько инстансов и координация» документа «Развёртывание».

### Срок ответа платформы (`getResponseTimeout`)

Ядро выполняет запросы одного пользователя по очереди, чтобы параллельные апдейты не затирали `userData`.
Предыдущий запрос ждётся до 10 секунд. Если платформа ждёт ответ ограниченное время, верните этот срок в мс:
тогда запрос ждёт предыдущий не дольше половины оставшегося срока, а потом выполняется параллельно — иначе ответ
опоздал бы. Алиса, SmartApp и Маруся возвращают `MAX_TIME_REQUEST` (2900 мс), мессенджерам срок не нужен: ответ
уходит через API.

```ts
class MyVoiceAdapter extends BasePlatformAdapter {
    getResponseTimeout(): number | null {
        return this.MAX_TIME_REQUEST;
    }
}
```

### Long polling (`getUpdates`)

Если платформа отдаёт обновления по запросу, реализуйте `getUpdates(signal)` — тогда бота можно запустить
`bot.startPolling()` без публичного адреса. Ядро вызывает метод в цикле и обрабатывает каждое обновление как
запрос вебхука (`setQueryData`, middleware, команды), но без `isCorrectQuery`: обновление получено от API по токену.

- Позицию чтения (`offset`, `marker`, `ts`) храните в адаптере: следующий вызов возвращает обновления после отданных.
- Запрос обязан завершаться по `signal`, иначе `bot.stopPolling()` и `bot.close()` ждут окончания долгого запроса.
  Передавайте его через `request.signal` встроенного `Request`, а не `AbortSignal.any([signal, ...])`: сигнал
  живёт весь сеанс polling, и в Node 20 `AbortSignal.any()` копит на нём память с каждым запросом.
- Временную ошибку (сеть, 5xx) бросайте исключением — ядро повторит вызов с паузой от 1 до 30 секунд. Если polling
  невозможен (неверный токен, конфликт с вебхуком), запишите причину в лог и верните `null`: ядро остановит цикл.
- Ответ пользователю в режиме polling уходит только через API платформы: тело `getContent` никто не получит.

```ts
class MyAdapter extends BasePlatformAdapter {
    #offset = 0;

    async getUpdates(signal: AbortSignal): Promise<unknown[] | null> {
        const request = new Request(this.appContext);
        request.maxTimeQuery = 35_000; // дольше, чем платформа держит запрос (25 с)
        request.signal = signal;
        const res = await request.send<{ id: number }[]>(
            `https://api.example.com/updates?offset=${this.#offset}&timeout=25`,
        );
        if (res.httpStatus === 401) {
            this.appContext?.logError('MyAdapter: неверный токен, polling остановлен.');
            return null;
        }
        if (!res.status || !res.data) {
            throw new Error(`HTTP ${res.httpStatus ?? 'нет ответа'}`);
        }
        const updates = res.data;
        if (updates.length) {
            this.#offset = updates[updates.length - 1].id + 1;
        }
        return updates;
    }
}
```

## Парсинг запроса (setQueryData)

Задача: Взять сырой `query` и заполнить поля `controller`. От того, как вы заполните контроллер, зависит корректная
работа бизнес-логики приложения

**Обязательные поля для заполнения:**

- `controller.userId` (string | number) — уникальный ID пользователя.
- `controller.userCommand` (string) — текст команды в нижнем регистре (нужно для поиска команд).
- `controller.originalUserCommand` (string) — оригинальный текст как есть.
- `controller.messageId` (number | string | null) — ID сообщения (нужно для определения начала диалога).
- `controller.appType` = `this.platformName` — тип платформы: по нему ядро находит адаптер в реестре.

**Опциональные, но важные поля:**

- `controller.nlu.setNlu(...)` — если платформа присылает NLU/интенты.
- `controller.userMeta` — метаданные (например, есть ли у юзера экран).
- `controller.payload` — дополнительные данные (например, нажатая кнопка).

Нюанс `messageId`: начало диалога определяется строго по `messageId === 0` — адаптер обязан выставлять `0` для первого сообщения диалога (иначе welcome-интент не сработает).

```ts
setQueryData(query: unknown, controller: BotController): boolean {
    const q = query as Record<string, unknown>;
    if (!q) {
        controller.platformOptions.error = 'Пустой запрос';
        return false;
    }

    controller.requestObject = query; // Сохраняем оригинал
    controller.appType = this.platformName; // Обязательно: ядро ищет адаптер по этому полю
    controller.userId = q.user_id as string | number;
    controller.userCommand = ((q.text as string) || '').toLowerCase().trim();
    controller.originalUserCommand = (q.text as string) || '';
    controller.messageId = q.message_id as string | number;

    // Если платформа присылает данные о юзере
    if (q.user) {
        controller.nlu.setNlu({
            thisUser: { username: (q.user as Record<string, unknown>).name as string },
        });
    }

    return true;
}
```

### Синхронно, если ждать нечего

`setQueryData` и `getContent` могут вернуть значение сразу или промис (`boolean | Promise<boolean>`,
`TContent`). Не объявляйте их `async`, если внутри нечего ждать: каждый async-метод на каждом запросе создаёт
промис и асинхронный кадр, а это заметная доля времени обработки (у встроенных адаптеров — до трети). Встроенные
адаптеры отдают промис только там, где есть сетевой вызов:

```ts
setQueryData(query: IMyQuery, controller: BotController): boolean | Promise<boolean> {
    // ...разбор запроса...
    const cached = userCache.get(controller.userId);
    if (cached) {
        controller.setThisUser(cached);
        return true; // синхронно: имя уже есть в кэше
    }
    return this.#loadUser(controller); // промис — только когда нужен запрос к API
}

getContent(controller: BotController): string | Promise<string> {
    // Без автоответа отвечать нечем — без промиса.
    return controller.skipAutoReply ? 'ok' : this.#send(controller);
}
```

Код, который вызывает методы адаптера напрямую, должен использовать `await`: он работает и со значением, и с
промисом, а `.then()` — только с промисом.

## События платформы (`controller.eventType` и `supportedEvents`)

Не-текстовые апдейты — фото, голосовое, нажатие callback-кнопки, редактирование сообщения, старт
диалога, подписка — роутятся через универсальный событийный слой. Адаптер приводит свой тип
апдейта к одному из значений `TEventType` и записывает его в `controller.eventType`, а разработчик
приложения пишет обработчик один раз для всех платформ сразу:

```ts
bot.addEvent('photo', async (ctx) => {
    ctx.text = 'Фото получено!';
});
```

Обработчики событий вызываются до шагов и команд. Если ваш адаптер не заполняет `eventType`,
любой запрос считается обычным сообщением (`'message'`), и платформа выпадает из событийного
роутинга — при этом ничего не падает, поэтому пропуск легко не заметить.

### Заполнение `controller.eventType`

Значение по умолчанию — `'message'`. Остальные значения выставляйте там, где разобрали тип
апдейта:

| Событие                                                                 | Когда выставлять                                                               |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `message`                                                               | обычный текстовый ввод, в том числе распознанная платформой речь (дефолт)      |
| `photo`, `voice`, `video`, `document`, `location`, `contact`, `sticker` | сообщение с вложением соответствующего типа                                    |
| `callback`                                                              | нажатие inline/callback-кнопки                                                 |
| `inline`                                                                | inline-запрос (пользователь печатает «@бот …» в поле ввода)                    |
| `message_edited`                                                        | пользователь отредактировал ранее отправленное сообщение                       |
| `channel_post`                                                          | сообщение или пост в канале                                                    |
| `start`                                                                 | первый вход в бота или навык; deep-link payload кладите в `controller.payload` |
| `subscribed`, `unsubscribed`                                            | подписка на бота и отписка от него                                             |
| `auth`                                                                  | завершение привязки аккаунта                                                   |
| `rating`                                                                | результат оценки приложения                                                    |

Полный перечень доступен константой `ALL_EVENT_TYPES`, проверка имени — функцией
`isEventType(name)`; и то, и другое экспортируется из `umbot`.

```ts
import { BasePlatformAdapter, pUtils } from 'umbot/plugins';
import { BotController, TEventType } from 'umbot';

interface IMyQuery {
    update_id?: number;
    user_id?: string;
    text?: string;
    photo?: { file_id: string };
    callback?: { payload?: unknown };
}

export class MyPlatformAdapter extends BasePlatformAdapter<IMyQuery> {
    platformName = 'my_platform';
    isVoice = false;
    supportedEvents: readonly TEventType[] = ['message', 'photo', 'callback'];

    isPlatformOnQuery(query: IMyQuery): boolean {
        return typeof query?.update_id === 'number';
    }

    setQueryData(query: IMyQuery, controller: BotController): boolean {
        controller.requestObject = query;
        controller.appType = this.platformName;
        controller.userId = query.user_id ?? '';

        if (query.callback) {
            // Нажатие кнопки: payload становится командой (см. «Callback-кнопки»)
            controller.eventType = 'callback';
            controller.payload = query.callback.payload as Record<string, unknown>;
            controller.userCommand = pUtils.normalizeActionPayload(query.callback.payload);
            controller.originalUserCommand = controller.userCommand;
            return true;
        }

        if (query.photo) {
            controller.eventType = 'photo';
        }

        controller.originalUserCommand = query.text ?? '';
        controller.userCommand = controller.originalUserCommand.toLowerCase().trim();
        return true;
    }

    async getContent(controller: BotController): Promise<string> {
        await Promise.resolve(controller.text);
        return 'ok';
    }
}
```

Во встроенных адаптерах есть две готовые функции-сопоставления, их удобно взять за образец:
`pUtils.telegramMessageEvent(message)` определяет событие по вложениям сообщения Telegram
(`photo`, `voice`, `video`, `document`, `location`, `contact`, `sticker`, иначе `message`), а
`pUtils.viberMessageEvent(type)` — по полю `message.type` у Viber (`picture` → `photo`,
`file` → `document` и так далее).

### Объявление `supportedEvents`

Поле `supportedEvents` — перечень событий, которые адаптер реально выставляет. Базовое значение
`BasePlatformAdapter` — `['message']`, поэтому платформе, умеющей только текст, поле можно не
трогать.

```ts
supportedEvents: readonly TEventType[] = ['message', 'photo', 'callback'];
```

Что важно понимать про это поле:

- **Оно не фильтрует обработку.** При обработке запроса `supportedEvents` не участвует: событие
  берётся из `controller.eventType`. Поле читается только в момент регистрации —
  `bot.addEvent(...)` предупреждает разработчика об опечатке в имени события и о событии, которого
  не выставляет ни один подключённый адаптер. Без объявления ваша платформа не сломается, но
  пользователи получат ложное предупреждение и решат, что событие не поддерживается.
- **Перечисляйте только реальность.** Событие в списке, которое `setQueryData` никогда не
  выставляет, отключит полезное предупреждение и спрячет чужую опечатку.
- **Прямая реализация `IPlatformAdapter`** (без наследования от `BasePlatformAdapter`) может поле
  не объявлять: ядро в этом случае считает его равным `['message']`.
- **Свои события — через расширение реестра.** Платформенное событие, которого нет в стандартном
  перечне (реакция на сообщение, покупка), заводится в событийный слой декларацией модуля: пакет
  адаптера расширяет `IEventTypeRegistry` — после этого имя типизируется в `bot.addEvent`,
  `controller.eventType` и `supportedEvents` без `any` и assertion:

    ```ts
    import type { IEventTypeRegistry } from 'umbot';

    declare module 'umbot' {
        interface IEventTypeRegistry {
            // Пользователь отреагировал на сообщение (emoji-реакция)
            'myplatform.reaction': { emoji: string };
        }
    }

    class MyAdapter extends BasePlatformAdapter {
        supportedEvents: readonly TEventType[] = ['message', 'myplatform.reaction'];
        // В setQueryData: controller.eventType = 'myplatform.reaction';
    }
    ```

    Стандартный переносимый перечень (`TStandardEventType`) от расширения не меняется — код с
    исчерпывающими проверками стандартных событий продолжает компилироваться. Событие без
    расширения реестра тоже работает в runtime (JS-код и `as never`), но без типизации и с
    предупреждением при регистрации обработчика — расширение реестра снимает и предупреждение,
    когда адаптер объявил имя в `supportedEvents`.

### Опции адаптера (`_knownPlatformOptions`)

Опции адаптера (второй аргумент конструктора) — строковые ключи: опечатка вроде
`telegram_webhook_repl` молча игнорируется, и бот работает не так, как ожидалось. Поэтому
`BasePlatform` при `init()` (подключении через `bot.use(...)`) сверяет переданные ключи со
списком известных и предупреждает о неизвестных с подсказкой ближайшего похожего ключа.

Свой адаптер объявляет ключи в protected-поле:

```ts
class MyPlatformAdapter extends BasePlatformAdapter {
    protected _knownPlatformOptions: readonly string[] = ['my_option'];
}
```

Общая для всех адаптеров опция `send_rate_limit` учитывается базовым классом, в поле её
включать не нужно. Если адаптер опций не принимает, объявите пустой список (`= []`): любой
переданный ключ даст предупреждение. Прямая реализация `IPlatformAdapter` (без наследования
от `BasePlatform`) в проверке не участвует.

Для справки — ключи встроенных адаптеров:

| Платформа                | `_knownPlatformOptions`                                                                             |
| ------------------------ | --------------------------------------------------------------------------------------------------- |
| Telegram                 | `telegram_webhook_reply`, `telegram_delete_webhook`, `telegram_bot_username`, `telegram_parse_mode` |
| VK                       | `vk_api_version`, `vk_confirmation_token`, `vk_load_user_info`, `vk_secret_key`                     |
| MAX                      | `max_callback_edit_message`, `secret`                                                               |
| Viber                    | `viber_api_version`, `viber_sender`                                                                 |
| Alisa, Marusia, SmartApp | нет (любой ключ даёт предупреждение)                                                                |

Для справки — перечни встроенных адаптеров:

| Платформа | `supportedEvents`                                                                                                                          |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Telegram  | `message`, `photo`, `voice`, `video`, `document`, `location`, `contact`, `sticker`, `callback`, `inline`, `message_edited`, `channel_post` |
| Viber     | `message`, `photo`, `video`, `document`, `contact`, `location`, `sticker`, `start`, `subscribed`, `unsubscribed`                           |
| MAX       | `message`, `callback`, `start`, `message_edited`                                                                                           |
| VK        | `message`, `callback`                                                                                                                      |
| SmartApp  | `message`, `start`, `rating`                                                                                                               |
| Алиса     | `message`, `auth`                                                                                                                          |
| Маруся    | `message`, `auth`                                                                                                                          |

## Работа с UI-компонентами (Кнопки, Карточки, Звуки)

Фреймворк оперирует абстракциями (`IButtonType`, `ICardInfo`). Платформы требуют специфичные форматы. Чтобы превратить
абстракцию в формат платформы, используются функции-процессоры.

### Кнопки

Вам нужно написать функцию, которая принимает массив абстрактных кнопок и возвращает объект, понятный платформе.
Метод `controller.buttons.getButtons(ваш_процессор)` сам вызовет вашу функцию и отдаст результат.
Результат может быть `null` (пустой список кнопок) — учитывайте это при формировании ответа.

```ts
// IButtonType экспортируется из корня 'umbot'
// 1. Пишем процессор
function myPlatformButtonProcessing(buttons: IButtonType[]): MyPlatformKeyboard {
    return {
        inline_keyboard: buttons.map((btn) => ({
            text: btn.title,
            callback_data: btn.payload ? JSON.stringify(btn.payload) : btn.title,
        })),
    };
}

// 2. Вызываем внутри getContent (результат может быть null, если кнопок нет)
const keyboard = controller.buttons.getButtons(myPlatformButtonProcessing);
```

`payload` кнопки — произвольное значение (`Record<string, unknown> | string`), а платформы принимают
строку. Сериализуйте его через `pUtils.serializePlatformPayload(payload, platformName, appContext)`:
при несериализуемом значении хелпер вернёт `null` и напишет в лог предупреждение вместо того, чтобы
уронить сборку всей клавиатуры.

#### Раскладка по рядам (`buttons.row()`)

Разработчик бота раскладывает кнопки по рядам через `ctx.buttons.row()`; в кнопке это видно как
группа `options._group` — у кнопок одного ряда она одинаковая, у кнопки без группы её нет. Если у платформы
клавиатура из рядов, не разбирайте группы сами — используйте `pUtils.layoutButtonRows`, как встроенные
адаптеры Telegram, VK, MAX и Viber. Хелпер собирает кнопки одной группы в один ряд, кнопке без группы
отдаёт отдельную строку, а ряд длиннее лимита платформы переносит с предупреждением в лог:

```ts
import { pUtils } from 'umbot/plugins';

function myPlatformButtonProcessing(buttons: IButtonType[], appContext?: AppContext): MyButton[][] {
    const items: pUtils.IButtonRowItem<MyButton>[] = buttons.map((btn) => ({
        group: btn.options?._group,
        item: { text: btn.title },
    }));
    // Второй аргумент — лимит кнопок в ряду; может зависеть от типов кнопок ряда
    return pUtils.layoutButtonRows(items, () => 5, 'MyPlatform', appContext);
}
```

#### Callback-кнопки и `bot.addAction`

Если платформа умеет callback-кнопки (нажатие приходит отдельным апдейтом с payload), адаптер
отвечает за то, чтобы это нажатие выглядело для бизнес-логики как обычная команда. Тогда
разработчику приложения достаточно написать:

```ts
bot.addAction('buy', (text, ctx) => {
    ctx.text = 'Оформляю заказ';
});
```

`bot.addAction(name, handler)` регистрирует обработчик как команду, которая срабатывает на текст, равный `name`
(без поиска подстроки), поэтому всё, что требуется от адаптера при разборе нажатия, — три вещи:

1. выставить `controller.eventType = 'callback'`;
2. положить в `controller.userCommand` нормализованный payload — через
   `pUtils.normalizeActionPayload(raw)`: строка `'buy'`, JSON `{"command":"buy"}` и `{"action":"buy"}`
   превращаются в `buy`;
3. сохранить разобранный payload в `controller.payload` (`pUtils.tryParse(raw)`), чтобы бизнес-логика
   могла прочитать дополнительные поля (их получает обработчик `bot.defineAction`).

Так устроены встроенные адаптеры Telegram, VK и MAX. Образец из `Telegram/Adapter.ts`:

```ts
import { pUtils } from 'umbot/plugins';
import { BotController } from 'umbot';

interface IMyCallback {
    id: string;
    data?: string;
    chat_id?: number;
}

function setCallbackQuery(callback: IMyCallback, controller: BotController): void {
    controller.eventType = 'callback';
    controller.userCommand = pUtils.normalizeActionPayload(callback.data);
    controller.originalUserCommand = callback.data || '';
    controller.payload = pUtils.tryParse(callback.data);

    // Технические данные нажатия — в изолированное хранилище адаптера:
    // из него их возьмёт API-фасад, чтобы ответить на нажатие.
    const data = pUtils.getPlatformRequestData<{ callbackId?: string; chatId?: number }>(
        controller,
        'my_platform',
    );
    data.callbackId = callback.id;
    if (callback.chat_id !== undefined) {
        data.chatId = callback.chat_id;
    }
}
```

`pUtils.getPlatformRequestData(controller, adapterKey)` — изолированное хранилище технических данных
запроса: общий контроллер не должен знать о полях конкретного транспорта, поэтому каждый адаптер
держит их под собственным ключом (обычно `this.platformName`). Оттуда же их читает API-фасад — см.
раздел ниже.

### Карточки и Изображения (Работа с БД)

Важно: `getImageToken` и `getSoundToken` находятся в `pUtils`, который экспортируется из `umbot/plugins`:

```ts
import { pUtils } from 'umbot/plugins';
import { ImageTokens, BotController } from 'umbot';
import { MyPlatformApi } from './MyPlatformApi';

async function myPlatformCardProcessing(cardInfo: ICardInfo, controller: BotController) {
    const elements = [];

    for (const image of cardInfo.images) {
        // Если токена еще нет, загружаем его
        if (!image.imageToken && image.imageDir) {
            image.imageToken = await pUtils.getImageToken(
                image.imageDir,
                'my_platform', // имя платформы
                controller,
                async (model: ImageTokens) => {
                    // 1. Загружаем файл в API платформы
                    const api = new MyPlatformApi(controller.appContext);
                    const uploadResult = await api.uploadImage(image.imageDir);

                    if (uploadResult?.id) {
                        // 2. Сохраняем токен в модель
                        model.imageToken = uploadResult.id;
                        // 3. Сохраняем модель в БД (чтобы в следующий раз не грузить заново)
                        if (await model.save(true)) {
                            return model.imageToken;
                        }
                    }
                    return null;
                },
            );
        }

        if (image.imageToken) {
            elements.push({
                type: 'image',
                photo_id: image.imageToken,
                title: image.title,
                description: image.desc,
            });
        }
    }
    return elements;
}
```

**Важно:** Callback функция (четвертый параметр `getImageToken`) вызывается **ТОЛЬКО при cache miss**, то есть когда:

- Токен еще не был сгенерирован (`!image.imageToken`)
- В базе данных нет сохраненного токена для этого файла

Если токен уже существует и валиден, callback не вызывается - используется кэшированное значение. Это позволяет избежать
лишних сетевых запросов и ускорить работу приложения.

### Звуки и Аудио

Аналогично изображениям, используется утилита `getSoundToken` и модель `SoundTokens`.

```ts
import { pUtils } from 'umbot/plugins';
import { SoundTokens } from 'umbot';
// Внутри процессора звуков:
const audioToken = await pUtils.getSoundToken(
    path,
    'my_platform',
    controller,
    async (model: SoundTokens) => {
        const api = new MyPlatformApi(controller.appContext);
        const res = await api.uploadAudio(path);
        if (res?.id) {
            model.soundToken = res.id;
            if (await model.save(true)) return model.soundToken;
        }
        return null;
    },
);
```

### Вспомогательные хелперы адаптера (`pUtils`)

Помимо `getImageToken`/`getSoundToken`, в `pUtils` (экспорт из `umbot/plugins`) есть хелперы, которые
используют встроенные адаптеры — их стоит переиспользовать и в кастомных:

**Разбор входящего запроса:**

- `tryParse<T>(raw)` — безопасный разбор JSON-строки payload (`null` при невалидном);
- `normalizeActionPayload(payload)` — приводит payload кнопки (`'buy'`, `{"command":"buy"}` или `{"action":"buy"}`) к строке `buy` в нижнем регистре для `userCommand`;
- `hasAnyNluKey(nlu)` — проверяет, есть ли в объекте NLU хоть какие-то данные (медиа/сущности/интенты);
- `setThisUserToNlu(controller, thisUser)` — заполняет сущность `thisUser` (данные об отправителе) в NLU контроллера;
- `telegramMessageEvent(message)` / `viberMessageEvent(type)` — сопоставляют тип входящего апдейта с универсальным `TEventType`;
- `getPlatformRequestData<T>(controller, adapterKey)` — изолированное хранилище технических данных запроса под ключом вашего адаптера (`callbackId`, `chatId` и т.п.).

**Сборка ответа:**

- `getChatText(text, tts)` — текст ответа для чат-платформ: при пустом `text` возвращает `tts` без разметки звуков;
- `getSpeechText(text)` — чистит TTS от звуковой разметки голосовых платформ (`#game_win#`, паузы, `<speaker>`) перед отправкой в синтез речи;
- `shouldProcessChatSound(controller, platformName)` — нужно ли вообще обрабатывать звук: есть добавленные звуки либо задан `speech_kit_token`;
- `defaultSoundProcessing(soundInfo, defaultSounds, defaultEffects?)` — стандартная подстановка звуков и эффектов (используют Алиса и Маруся);
- `getCorrectButtons(buttons, limit, appContext?)` — обрезает массив кнопок до лимита платформы (дефолт 10; с `appContext` пишет предупреждение об усечении);
- `serializePlatformPayload(payload, platform, appContext?)` — сериализует payload кнопки в строку, возвращает `null` с предупреждением вместо исключения;
- `layoutButtonRows(items, getRowLimit, platform, appContext?)` — раскладывает кнопки по рядам клавиатуры по `options._group` (`buttons.row()`) с учётом лимита ряда (см. «Раскладка по рядам» выше).

**Медиа-токены:** `getImageToken` и `getSoundToken` разобраны выше; `cacheMediaToken(model, controller)` —
записывает уже полученный токен в модель `ImageTokens`/`SoundTokens`. Кэш здесь — оптимизация, а не
условие работы: без подключённого DB-адаптера запись просто не происходит, и это не ошибка.

Полный список с сигнатурами — в типах `src/plugins/platforms/Base/utils.ts` (JSDoc каждого хелпера).

```ts
import { pUtils } from 'umbot/plugins';

// Внутри setQueryData при разборе нажатия кнопки
// (normalizeActionPayload сам приводит результат к нижнему регистру):
controller.userCommand = pUtils.normalizeActionPayload(payload);
controller.originalUserCommand = controller.userCommand;
```

## Входящие вложения

Опциональный `getAttachments(controller): IAttachment[]` вызывается хелпером из
`umbot/plugins`, когда обработчик запросил вложения. Возвращайте дескрипторы в порядке
входящего сообщения и оставляйте сетевой запрос внутри `download(options)`. Без
метода или при отсутствии файлов хелпер возвращает `[]`.

```ts
import type { BotController } from 'umbot';
import { downloadAttachmentFile, makeAttachment, type IAttachment } from 'umbot/plugins';

// Метод внутри класса адаптера.
getAttachments(controller: BotController): IAttachment[] {
    const photo = this.readPhoto(controller.requestObject);
    if (!photo) return [];
    const { appContext } = controller;
    return [
        makeAttachment(
            this.platformName,
            {
                kind: 'photo',
                mimeType: photo.mimeType,
                fileName: null,
                fileSize: null,
                url: photo.url,
                native: photo,
            },
            (options) => downloadAttachmentFile(appContext, photo.url, options),
        ),
    ];
}
```

`makeAttachment(platform, fields, loader)` — публичный хелпер `umbot/plugins`: приводит поля
payload к общему `IAttachment`, а сетевой запрос оставляет в ленивом `download()`. `asString` и
`asNumber` из того же модуля отсекают пустые/нечисловые значения полей платформы.

В примере `readPhoto` разбирает формат платформы и проверяет происхождение URL.
Общий загрузчик читает тело порциями с пределом размера и тайм-аутом. Для запроса
с токеном задайте разрешённый хост в адаптере, передайте `headers` и
`redirect: 'error'` четвёртым аргументом загрузчика.

`IAttachmentDownloadOptions.allowRedirectHosts` задаёт разрешённые цели переходов;
без него `downloadAttachmentFile` разрешает только исходный хост и порт, максимум
три редиректа в пределах одного тайм-аута. Секретные URL следует загружать с
`requestInit: { redirect: 'error' }`, как Telegram. Встроенный транспорт проверяет
IP-адрес назначения при установлении соединения. Пользовательский
`AppContext.attachmentHttpClient` отвечает за собственную сетевую политику.
[Подробности загрузки](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/http-client#редиректы-при-загрузке-вложений).

## API-фасад платформы (`createApi`)

`controller.api` — унифицированный доступ к исходящим возможностям платформы прямо из бизнес-логики:
отправить фото или файл, ответить на нажатие кнопки, не конструируя вручную платформенные
Request-классы.

```ts
bot.addEvent('callback', async (ctx) => {
    await ctx.api?.answerCallback('Принято');
    await ctx.api?.sendPhoto('./report.png', { caption: 'Ваш отчёт' });
    ctx.skipAutoReply = true; // ответ уже отправлен вручную
});
```

Фасад выбирает сам адаптер — опциональным методом `createApi(controller)`. Базовая реализация
возвращает `null` (фасад недоступен), поэтому по умолчанию `controller.api` на кастомной платформе
равен `null`, и включается он переопределением одного метода — правки ядра не нужны. Фасад ленивый:
объект создаётся при первом обращении к `ctx.api`, запросы без API-вызовов за него не платят.

Голосовым платформам (Алиса, SmartApp, Маруся) фасад не нужен: их ответ формируется телом вебхука,
а медиа отправляются через `controller.card` / `controller.sound`. Такие адаптеры метод не
переопределяют.

### Контракт `IControllerApi`

| Метод                              | Назначение                                                                     |
| ---------------------------------- | ------------------------------------------------------------------------------ |
| `sendOutgoingDocument?(file)`      | Отправить документ из `path`/`url`+`size`/`buffer` (общий API `sendDocument`)  |
| `sendPhoto(image, params?)`        | Отправить изображение; `params.caption` — подпись                              |
| `sendDocument(file, params?)`      | Отправить документ или файл                                                    |
| `sendAudio(file, params?)`         | Отправить аудио                                                                |
| `sendVideo(file, params?)`         | Отправить видео                                                                |
| `answerCallback(text, showAlert?)` | Ответить на нажатие callback-кнопки (уведомление или snackbar)                 |
| `can(method)`                      | Поддерживает ли платформа метод — имена методов перечислены типом `TApiMethod` |

Методы отправки возвращают `Promise<Record<string, unknown> | null>`: `null` — отправить не
удалось. Интерфейсы `IControllerApi`, `IApiMediaParams` и тип `TApiMethod` экспортируются из
`umbot`.

`sendOutgoingDocument` — опциональный метод для кросс-платформенного `sendDocument` из
`umbot/plugins`: он принимает `TOutgoingDocument` (`path`, `url` + `size` или `buffer` с
`filename`, плюс `caption`/`cache`) и возвращает `true`, если платформа приняла файл.
Адаптер сам решает, как загрузить файл, и вправе кэшировать выданный токен — встроенные
адаптеры хранят его в таблице `DocumentTokens` (её описание есть в `DB_TABLES_SCHEMA`).
Если метод не реализован, `sendDocument` бросает `BotUnsupportedError` — голосовые платформы
и платформы без исходящих файлов его не переопределяют сознательно.

### Реализация фасада для своей платформы

Фасад — обычный объект, а не класс. Собирайте его фабрикой, которая замыкается на контроллер;
технические данные запроса (идентификатор нажатия, чат) берите из хранилища адаптера, заполненного
в `setQueryData`.

```ts
import { pUtils } from 'umbot/plugins';
import { BotController, IApiMediaParams, IControllerApi, TApiMethod } from 'umbot';

const MY_SUPPORTED: readonly TApiMethod[] = ['sendPhoto', 'answerCallback'];

interface IMyApiData extends Record<string, unknown> {
    callbackId?: string;
    chatId?: number;
}

export function makeMyApi(controller: BotController): IControllerApi {
    const data = (): IMyApiData =>
        pUtils.getPlatformRequestData<IMyApiData>(controller, 'my_platform');
    const recipient = (): string | number | null => data().chatId ?? controller.userId;

    return {
        async sendPhoto(
            image: string,
            params?: IApiMediaParams,
        ): Promise<Record<string, unknown> | null> {
            const chatId = recipient();
            if (!chatId) {
                // Без адресата не отправляем битый запрос — явный warn в лог
                controller.appContext?.logWarn(
                    'controller.api.sendPhoto(): не удалось определить адресата.',
                );
                return null;
            }
            // здесь — вызов вашего API-клиента платформы
            return { chatId, image, caption: params?.caption ?? '' };
        },
        async sendDocument(): Promise<Record<string, unknown> | null> {
            return null; // платформа не умеет — честно отдаём null (и can() === false)
        },
        async sendAudio(): Promise<Record<string, unknown> | null> {
            return null;
        },
        async sendVideo(): Promise<Record<string, unknown> | null> {
            return null;
        },
        async answerCallback(text: string): Promise<Record<string, unknown> | null> {
            const callbackId = data().callbackId;
            if (!callbackId) {
                controller.appContext?.logWarn(
                    'controller.api.answerCallback(): у текущего запроса нет callback-идентификатора — кнопка не была нажата.',
                );
                return null;
            }
            return { callbackId, text };
        },
        can(method: TApiMethod): boolean {
            return (MY_SUPPORTED as readonly string[]).includes(method);
        },
    };
}
```

Остаётся подключить фабрику к адаптеру — одним методом:

```ts
// Метод адаптера
createApi(controller: BotController): IControllerApi | null {
    return makeMyApi(controller);
}
```

Правила, которые соблюдают встроенные фасады:

- **`can()` не врёт.** Метод возвращает `false` там, где платформа физически не умеет операцию.
  Так, фасад Viber отвечает `false` на все методы: его Bot API принимает медиа только по публичному
  URL и с обязательным `size`, которых у фасада нет.
- **Не отправлять заведомо битый запрос.** Не удалось определить адресата или идентификатор
  нажатия — предупреждение в лог и `null`, а не запрос в API с пустым полем.
- **Неподдерживаемый метод возвращает `null`, а не бросает исключение.** Бизнес-логика
  кросс-платформенная: один и тот же обработчик выполняется и на платформе, где метод есть, и там,
  где его нет.

Диспетчер `makePlatformApi(controller)` из `umbot/plugins` собирает фасад встроенной платформы по
`controller.appType` — он оставлен для ручного использования, ядро им не пользуется.

## Управление состояниями (State / Local Storage)

Некоторые платформы (Алиса, SmartApp) умеют хранить состояние диалога на своей стороне. Это позволяет не делать лишних
запросов в БД.

Чтобы поддержать это, нужно реализовать 3 метода:

1. `isLocalStorage(controller)` — возвращает true, если платформа поддерживает локальное хранилище.
2. `getLocalStorage(controller)` — возвращает данные, которые платформа прислала в запросе (обычно лежат в
   controller.state).
3. `setLocalStorage(data, controller)` — вызывается фреймворком, если нужно сохранить данные на стороне платформы (если
   платформа не делает это автоматически через ответ).

Нюанс: В `setQueryData` вы должны указать, в какое поле ответа класть стейт, заполнив
`controller.platformOptions.stateName` (например, 'session_state' или 'user_state_update').

## Формирование ответа (getContent)

**Задача:** Собрать финальный ответ согласно контракту платформы.
Метод принимает `controller` (со всей бизнес-логикой, текстом, кнопками) и `stateData` (данные для локального
хранилища).
Здесь есть две парадигмы ответов:

**Парадигма А:** Webhook-Response (Алиса, SmartApp)
Платформа ждет JSON в теле HTTP-ответа.

```ts
async getContent(controller: BotController, stateData?: Record<string, unknown>): Promise<object> {
    // 1. Собираем UI через наши процессоры
    const buttons = controller.buttons.getButtons(myPlatformButtonProcessing);
    const cards = await controller.card.getCards(myPlatformCardProcessing, controller);

    // 2. Формируем ответ
    const response = {
        text: Text.resize(controller.text, 1024), // ОБЯЗАТЕЛЬНО режьте текст по лимитам!
        tts: controller.tts,
        buttons: buttons,
        card: cards,
        end_session: controller.isEnd
    };

    // 3. Добавляем состояние (если платформа его поддерживает)
    if (controller.platformOptions.stateName && stateData) {
        response[controller.platformOptions.stateName] = stateData;
    }

    return response;
}
```

**Парадигма Б:** API-Call (Telegram, VK, Max)
Платформа ждет, что вы сами отправите ответ через её API, а вебхуку нужно просто вернуть 200 OK.

Флаг `controller.skipAutoReply` — это сигнал **для ядра**: «запрос уже отвечен или не требует ответа».
Его выставляет адаптер (обычно в `setQueryData`) или middleware, когда запрос обработан без бизнес-логики —
например, неизвестное событие платформы, на которое нельзя ответить. `getContent` лишь **учитывает** флаг:
видит его и не отправляет сообщение через API, а возвращает ядру нейтральное тело для вебхука.
Ядро в любом случае отвечает на вебхук HTTP 200 — это важно: на 5xx Telegram реплеит апдейт бесконечно,
а VK отключает сервер.

Неожиданные события платформы, которые ваш адаптер не может обработать, помечайте именно `skipAutoReply = true`
в `setQueryData` (с `return true`), а не `return false` — второй вариант приведет к HTTP 400.

```ts
async getContent(controller: BotController): Promise<string> {
    // 1. Запрос не требует автоответа? Просто возвращаем заглушку для вебхука.
    if (controller.skipAutoReply) {
        return 'ok';
    }

    const api = new MyPlatformApi(controller.appContext);

    // Собираем все UI-компоненты
    const keyboard = controller.buttons.getButtons(myPlatformButtonProcessing);
    const attachments = await controller.card.getCards(myPlatformCardProcessing, controller);
    const sounds = await controller.sound.getSounds(controller.tts, mySoundProcessing, controller);

    // Передаем их в API платформы (формат зависит от самой платформы)
    await api.sendMessage(controller.userId, Text.resize(controller.text, 4096), {
        keyboard,
        attachments, // Пример для Discord/VK
        audio: sounds // Пример
    });

    // 2. Возвращаем заглушку для вебхука
    return 'ok';
}
```

> Возвращаемое значение из getContent пойдет в тело HTTP-ответа на вебхук. Если платформа требует специфичный JSON-ответ
> на сам факт получения вебхука (даже если вы уже отправили сообщение через API) — верните этот JSON. Если платформа
> принимает любой статус 200 OK — просто верните строку 'ok' или пустой объект.

### Тестовый набор данных (getQueryExample)

Для локального тестирования через `BotTest` определите метод `getQueryExample`.
Этот метод эмулирует запрос от платформы, позволяя проверить работу приложения до деплоя.
В базовом классе есть generic-заглушка, но для **тестируемого** адаптера метод обязателен:
без переопределения `BotTest.simulate()` не сможет сгенерировать валидный payload вашей платформы.

**Важно:** Формат возвращаемого объекта должен точно соответствовать структуре запроса,
которую вы парсите в `setQueryData`.

```ts
// Для тестирования через BotTest
getQueryExample(
    query: string,
    userId: string,
    count: number,
    state: Record<string, unknown> | string,
): Record<string, unknown> {
    // Возвращаем объект в формате ВАШЕЙ платформы
    // Этот же формат будет парситься в setQueryData
    return {
        message: {
            sender: { user_id: userId },
            body: {
                text: query,
                seq: count,
                // Пример MAX: идентификатор сообщения для controller.messageId —
                // строковый body.mid (числовой seq остался фолбэком на старые тела);
                // по mid работают editMessage/deleteMessage
                mid: `m${count}`,
            },
        },
        state: state,
    };
}
```

## Остальные точки расширения контракта

### Служебные запросы и shortcut-ответы (`sendInInit`)

Некоторые платформы присылают служебные запросы, на которые нужно ответить
заготовленным ответом, **не проходя бизнес-логику приложения**:

- **Алиса** периодически шлёт `ping` для проверки доступности навыка;
- **VK** при первичной настройке вебхука присылает `confirmation` — нужно
  вернуть строку-подтверждение;
- **SmartApp** может присылать healthcheck-запросы.

Чтобы не запускать middleware/commands/action для таких запросов, в `setQueryData`
установите `controller.platformOptions.sendInInit` — фреймворк проверит это поле
**сразу после** `setQueryData` и, если оно заполнено, вернёт его как ответ,
пропустив всю дальнейшую обработку.

```ts
setQueryData(query, controller) {
    // ... обычная обработка ...

    // Яндекс прислал ping?
    if (query.request.original_utterance === 'ping') {
        controller.platformOptions.sendInInit = {
            version: '1.0',
            response: { text: 'pong' },
        };
        // Важно вернуть true: при false ядро ответит на вебхук HTTP 400,
        // а Telegram по 4xx/5xx бесконечно реплеит апдейт, VK — отключает сервер.
        return true;
    }
    return true;
}
```

Формат значения sendInInit: string | object | null:

- object — будет отправлен в тело HTTP-ответа как JSON (для Алисы, SmartApp — это структура { version, response, ... }).
- string — будет отправлен как plain text (для VK confirmation).
- null / undefined — обычная обработка (по умолчанию).

### Служебные события через `addEvent` (`eventHandlersOnly`)

Для события, которое должно попасть только в обработчики `bot.addEvent` и не запускать шаги,
команды и fallback (`message_edited`, реакция, отписка), выставьте в `setQueryData`:

```ts
setQueryData(query, controller) {
    if (query.type === 'message_edited') {
        controller.eventType = 'message_edited';
        // Команды и fallback не запускаются: событие обрабатывают только addEvent.
        controller.platformOptions.eventHandlersOnly = true;
        // Если ответ на событие не нужен — ещё и skipAutoReply (см. ниже).
        controller.skipAutoReply = true;
        return true;
    }
    return true;
}
```

Контракт:

- обработчики `addEvent` для этого `eventType` получают событие первыми и, если не вернули `false`,
  обработка на них заканчивается;
- если обработчиков нет, `bot.run()` сразу отвечает `'ok'` (HTTP 200) — без middleware,
  очереди, userData и команд. Подписчики `onTurn` при этом получают сокращённый turn
  (`beforeTurn → afterHandler(skipped) → afterResponse('ok') → afterSave(skipped)`), чтобы
  история сообщений видела `message_edited`, не создавая обращений к БД;
- если все обработчики вернули `false`, конвейер команд всё равно не запускается;
- `eventHandlersOnly` не подавляет отправку ответа сам по себе — это делает `skipAutoReply`.
  Если обработчик заполняет `ctx.text` и ответ должен уйти, `skipAutoReply` не выставляйте.

Флаг — часть публичного контракта адаптера: его отсутствие в `.d.ts` заставляло внешние адаптеры
приводить `platformOptions` к `any`, чтобы прогнать только `addEvent`.

### Лимиты платформы (Rate Limit)

Если у платформы есть жесткий лимит запросов в секунду (например, 30 req/sec у Telegram/Max), укажите это в классе
адаптера. Значение `limit` читает встроенный middleware `rateLimiter`.

```ts
export class MyPlatformAdapter extends BasePlatformAdapter {
    limit = 30; // Сообщаем фреймворку о лимите
}
```

Само по себе поле `limit` ничего не ограничивает — **необходимо явно подключить middleware rateLimiter**:

```ts
import { Bot } from 'umbot';
import { rateLimiter } from 'umbot/middleware';
import { TelegramAdapter } from 'umbot/plugins';

const bot = new Bot();
bot.use(new TelegramAdapter('YOUR_TOKEN'));
bot.use(rateLimiter());
```

Только после этого фреймворк будет использовать значение `limit` из адаптера для ограничения количества запросов.

### Соблюдение тайм-аутов

Голосовые платформы жестко ограничивают время ответа: фреймворк ориентируется на пороги `WARNING_TIME_REQUEST = 2000 мс`
(предупреждение) и `MAX_TIME_REQUEST = 2900 мс` (ошибка) — у Алисы лимит около 3 секунд, у других платформ он отличается.
Проверка не выполняется автоматически: в своём `getContent` вызовите `this._timeLimitLog(controller)` после формирования
ответа. Так поступают встроенные **голосовые** адаптеры (Alisa, Marusia, SmartApp); адаптеры чат-платформ его не вызывают.
Без вызова медленные ответы не попадут в логи. Пороги можно переопределить
в наследнике. И главное — не делайте тяжелых синхронных операций внутри getContent.

Время считается от метки, которую ставит `updateTimeStart(controller)` (ядро вызывает его перед
бизнес-логикой), а `getProcessingTime(controller)` возвращает прошедшие миллисекунды. Оба метода
публичные — пользуйтесь ими, если считаете собственные метрики. Метки берутся из общих грубых
часов процесса: точность — около 10 мс (для порогов warning/error в секунды этого достаточно).
Для микросекундных замеров берите `performance.now()` сами.

### Ответ на запрос оценки (`getRatingContext`)

Когда бизнес-логика выставила `controller.isSendRating = true`, ядро собирает ответ не через
`getContent`, а через `getRatingContext(controller)`. Базовая реализация просто вызывает
`getContent`, поэтому переопределять метод нужно только платформам со специальным форматом запроса
оценки (так делает SmartApp).

```ts
// Метод адаптера: TContent допускает и объект, и промис
getRatingContext(controller: BotController): Promise<object> {
    return Promise.resolve({
        messageName: 'CALL_RATING',
        payload: { text: controller.text },
    });
}
```

### Активные рассылки (`send`)

`bot.send(userId, текстИлиКонтроллер, platform)` позволяет приложению написать пользователю первым.
Ядро находит адаптер по имени платформы и вызывает его метод `send(userId, controllerOrText)`.

Базовая реализация уже рабочая: строку она оборачивает в контроллер, подставляет `userId` и вызывает
`getContent`. Для платформы, которая отправляет ответ через API (парадигма Б), этого достаточно —
специально ничего делать не нужно. Переопределяйте метод, только если платформа требует другого
запроса для проактивных сообщений или не поддерживает их вовсе — тогда верните `false`.

Базовый `send()` помечает контроллер флагом `platformOptions.isProactive = true`: входящего запроса нет,
поэтому `getContent` не должен отвечать телом вебхука (как `telegram_webhook_reply`) — только запросом к API.
По этому же флагу выбирайте адресата — везде, где отправка выбирает чат (текст, карточки, звуки, загрузка
медиа): при `isProactive` получатель — аргумент `send()` (`controller.userId`), а чат, сохранённый из
входящего запроса (`requestData.chatId`/`peerId`), принадлежит прошлому диалогу и не должен перехватывать
рассылку.

`send()` адресует личный диалог и не наследует тему: базовая реализация сбрасывает `controller.threadId`
входящего запроса. Явная тема — только `sendTo({ userId/chatId, threadId })`: `sendTo` кладёт её в
`platformOptions.threadId`, и `#sendNow` сохраняет её на время отправки. Если пишете свой `send()`,
повторяйте это правило: тема из контроллера текущего запроса — чужая для проактивного сообщения.
Чтобы `bot.send()` сообщал о недоставленном сообщении, передайте результат запроса отправки в
`this.checkSendResult(controller, result)`: при `null`/`false` он выставит `controller.platformOptions.sendFailed`,
и `send()` вернёт `false`. Тело ответа на вебхук при этом не меняется: вернуть ошибку из `getContent` нельзя, иначе
платформа повторит доставку. Пустой ответ (нет ни текста, ни карточек, ни звуков — отправлять нечего) тоже
отмечайте недоставкой: `this.checkSendResult(controller, null)`, иначе `broadcast()` посчитает его успешным.

```ts
this.checkSendResult(controller, await myApi.sendMessage(controller.userId, controller.text));
return 'ok';
```

Темп рассылки задаёт поле `sendLimit` (сообщений в секунду, по умолчанию `null` — без ограничения): базовый `send()`
выдерживает интервал между отправками, даже если `bot.send()` вызывают параллельно, а ответы на входящие запросы
не ограничивает. Задайте лимит платформы, чтобы `bot.broadcast()` не упирался в ошибки частоты; пользователь может
переопределить его опцией адаптера `send_rate_limit`.

```ts
class MyAdapter extends BasePlatformAdapter {
    sendLimit = 20; // лимит API платформы на исходящие сообщения
}
```

Если одна отправка делает несколько вызовов API платформы (например, загрузка медиа перед отправкой, как у
карточек VK), резервируйте дополнительные слоты лимита методом `consumeSendLimit(count)` — очередь рассылки
разредится, и общий лимит запросов платформы не будет превышен. Вызывайте его перед вспомогательными вызовами:
слот самой отправки `send()` учитывает сам. Без заданного лимита метод ничего не делает. Из обработчиков
карточек и звуков удобнее хелпер `pUtils.consumeUploadRate(controller, platformName, apiCalls)` — он сам
находит адаптер платформы в реестре (встроенные адаптеры VK и MAX используют именно его).

```ts
// Отправка с загрузкой файла: два вызова подготовки + сама отправка
this.consumeSendLimit(2);
const upload = await myApi.uploadPhoto(controller, path);
```

### Адресация сообщений (`getSentMessageId`, `getSentMessageRef`, `editMessage`, `deleteMessage`)

Эти опциональные методы включают полноценную адресацию: `bot.sendTo()` — отправку в чат/тред
с возвратом ссылки, `bot.editMessage()` и `bot.deleteMessage()` — работу с уже доставленным
сообщением. Без методов операция честно отклоняется (`BotUnsupportedError`) или `sendTo` возвращает
`null` — молчаливого успеха нет.

- **`getSentMessageId(result)`** — извлекает идентификатор отправленного сообщения из ответа API.
  Ядро вызывает его из `checkSendResult()` и кладёт в `controller.platformOptions.sentMessageId`,
  откуда собирает `IMessageRef`. Реализуйте, если API платформы возвращает id созданного сообщения
  (Telegram `result.message_id`, MAX `message.body.mid`, VK — число или массив после разворачивания `response`).
- **`getSentMessageRef(result, destination)`** — уточняет адрес доставки, если платформа резолвит его
  при отправке: `sendTo({ userId })` в Slack открывает DM, и `chat.postMessage` возвращает фактический
  `channel`. Без метода ссылка осталась бы с `userId`, и `editMessage` не нашёл бы сообщение. Ядро
  вызывает его из `checkSendResult()` только при проактивной отправке и сливает результат с адресом
  `sendTo()`: фактический `chatId`/`threadId` главнее адреса назначения. `messageId` можно вернуть
  здесь же — тогда `getSentMessageId` не обязателен.
- **`editMessage(ref, controller)`** — изменяет сообщение: текст из `controller.text`/`tts`,
  кнопки из `controller.buttons`; адрес — `ref.chatId`/`ref.messageId`. Возвращает ту же ссылку
  или `null` при отказе API.
- **`deleteMessage(ref)`** — удаляет сообщение, возвращает `true` при подтверждении платформы.
- **`sendTyping(controller)`** — показывает «печатает» в чате: `bot.typing()` разово и «печатает»
  в `bot.streaming()`, пока первое сообщение не отправлено. Действие индикатора недолговечно
  (~5 с у Telegram) — повторяет вызов ядро, адаптеру достаточно одного показа. Адрес чата —
  `controller.chatId` или `controller.userId`; возвращайте `true`, только если платформа
  подтвердила показ (Telegram — `sendChatAction` с `action: 'typing'`, VK — `messages.setActivity`,
  MAX — `POST /chats/{chatId}/actions` с `{"action":"typing_on"}`; у MAX адрес — только `chatId`:
  `/chats/{id}` принимает идентификатор чата, не пользователя).
- **`sendEphemeral(userId, controllerOrText)`** — отправляет сообщение, видимое только получателю
  (Slack-style ephemeral, Discord interaction followup с флагом `EPHEMERAL`; Telegram — `sendMessage`
  с `ephemeral_message_parameters`, Bot API 10.2+, поле — с 10.3). Реализуйте, только
  если платформа умеет скрывать сообщение от остальных участников канала; базовой реализации
  сознательно нет: без метода `bot.ephemeral()` бросает `BotUnsupportedError`, а не отправляет
  публично. Наличие метода — признак capability: тогда же адаптер читает флаг
  `controller.platformOptions.ephemeral` в `getContent` и формирует скрытый ответ на текущий
  запрос. Получатель — первый аргумент; канал и тред — `controller.platformOptions.chatId` и
  `controller.threadId`. `false` — платформа отклонила отправку. Не делегируйте этот метод
  обычному `send()`: такой fallback может опубликовать скрытое содержимое в канале.

Также реализуйте **`getBusyResponse()`**, если платформе не подходит пустое `'ok'` как подтверждение
для необработанного запроса (`turnConcurrency: 'drop'`/`'latest'`, переполнение очереди `'serial'`).
Очередь вычисляет этот ответ только при отказе; внешние провайдеры также должны читать
`context.busyResponse` лениво, когда задача действительно не будет выполнена.

Если ID сообщения уникален только внутри диалога, выставьте
`controller.platformOptions.messageIdScope = 'conversation'` при разборе события.
`controller.messageRef` сохранит признак; `editMessage` и `deleteMessage` должны выбрать
параметр API по `ref.messageIdScope`. Отсутствие признака означает `platform`. Пример —
VK callback: `cmid` для редактирования и `cmids` для удаления вместо глобальных ID.

Кроме того, в `setQueryData` заполняйте **`controller.chatId`** (и `controller.threadId` для тредов) —
адрес разговора текущего запроса: из него ядро строит ключ разговорной сессии и `controller.messageRef`.
В личном диалоге `chatId` равен `userId` или остаётся `null`; адресат проактивной отправки
(`send`/`sendTo`) живёт в `platformOptions.chatId` — не путайте их.

### Единый формат ошибок API (`getErrorMsg`, `getErrorToken`)

Клиенты встроенных платформ логируют сбои одинаково, и те же хелперы доступны вашему адаптеру
(экспорт из `umbot/plugins`):

- `getErrorMsg(error, path, url)` — сообщение об ошибке запроса: источник, URL и текст ошибки;
- `getErrorToken(platform, methodName)` — сообщение о том, что для платформы не задан токен.

```ts
import { getErrorMsg, getErrorToken } from 'umbot/plugins';
import { AppContext } from 'umbot';

async function callMyApi(appContext: AppContext, url: string): Promise<unknown | null> {
    const token = appContext.appConfig.tokens['my_platform']?.token;
    if (!token) {
        appContext.logError(getErrorToken('my_platform', 'callMyApi'));
        return null;
    }
    try {
        const response = await fetch(url, { headers: { Authorization: token } });
        return await response.json();
    } catch (error) {
        appContext.logError(getErrorMsg(error as Error, 'MyPlatformRequest', url));
        return null;
    }
}
```

> В собственном HTTP-клиенте платформы всегда задавайте тайм-аут — запрос без ограничения времени
> подвешивает обработку вебхука. Встроенные клиенты построены на классе `Request` из `umbot`, у
> которого тайм-аут задан по умолчанию (подробности — в документе `http-client.md`).

### Типизированные ошибки API (`BotPlatformError`, `platformErrorFromRequest`)

Политика ошибок одна: `getContent` **не бросает** на отказ API платформы — он пишет причину
в лог и возвращает нейтральное тело (иначе платформа повторит доставку вебхука бесконечно
или отключит сервер). `editMessage`/`deleteMessage` возвращают `null`/`false` — так поступают
все встроенные адаптеры.

Если вызывающему коду нужна категория отказа (`auth`/`rate_limit`/…), адаптер может бросить
`BotPlatformError` из `editMessage`/`deleteMessage`: `bot.sendTo()`/`editMessage()`/`deleteMessage()`
пробросят её без изменений. Это опциональная типизация поверх контракта `null`/`false`,
а не замена: `BotPlatformError` не бросается из `getContent`.

```ts
import { platformErrorFromRequest } from 'umbot';
import { Request } from 'umbot';

async function sendMyMessage(
    appContext: AppContext,
    chatId: string,
    text: string,
): Promise<unknown> {
    const res = await new Request(appContext).send<MyApiResponse>(buildUrl(chatId, text));
    if (!res.status) {
        // Категория по HTTP-статусу (401 → auth, 403 → permission, 429 → rate_limit,
        // 4xx → bad_request, 5xx → server, нет ответа → network), нативный код платформы,
        // если вы его извлекли, и Retry-After из заголовка или retry_after из тела 429
        // сохраняются в ошибке.
        throw platformErrorFromRequest(res, { platform: 'my_platform', action: 'sendMessage' });
    }
    return res.data;
}
```

- `retryable` ошибки подскажет, стоит ли повторять: network/server/rate_limit — временные,
  auth/permission/bad_request/unsupported — нет. Политику повторов (сколько раз, какой backoff)
  задаёт вызывающий код: фреймворк не повторяет отправки автоматически, чтобы не выполнять
  неидемпотентные операции дважды.
- Отказ «самой операции» (платформа не умеет редактировать/удалять) — это `BotUnsupportedError`
  от ядра, не `BotPlatformError`.

## HTTP ingress, ранний ack и batch (3.2)

Все новые методы `IPlatformAdapter` опциональны. Типы `IIngressRequest`, `IIngressResult`,
`IIngressAck`, `IAckEarly`, `ISplitDeliveryResult`, `IWebhookRefusal` экспортируются из `umbot`.

`handleIngress(request)` получает GET/POST, URL, заголовки, исходные `rawBodyBuffer` и UTF-8
`rawBody` после проверки лимита тела. Для подписи используйте байты. `null` означает только
чужой маршрут: ядро пробует следующий ingress в порядке регистрации, затем legacy POST JSON.
Распознанный запрос с неверной или отсутствующей подписью обязан вернуть `{ ack: { statusCode: 401 } }`,
без fallthrough. `{ ack }` завершает HTTP-вход (challenge/ошибка); `{ query }` продолжает pipeline.
Подпись проверяет сам ingress; ядро не вызывает `isCorrectQuery` повторно. Без ingress JSON-вход сохранён.

```ts
import type { IIngressRequest, IIngressResult } from 'umbot';
import { pUtils } from 'umbot/plugins';

// Методы внутри класса адаптера; секрет поступает из окружения приложения.
function handleIngress(request: IIngressRequest, secret: string): IIngressResult | null {
    if (request.url !== '/my-platform') return null;
    if (!pUtils.verifyHmacSha256(secret, request.rawBodyBuffer, request.headers['x-signature'])) {
        return { ack: { statusCode: 401 } };
    }
    return { query: JSON.parse(request.rawBody) as object };
}
```

`pUtils.verifyHmacSha256(secret, body, signature, { encoding?: 'hex' | 'base64', prefix? })`
и `verifyPlainSecret(expected, received)` сравнивают секреты timing-safe. `parseFormBody(rawBody)`
декодирует percent-encoding и `+`, исключает прототипные ключи; вложенный `payload` разбирайте JSON.parse.
Протокольные префиксы и свежесть timestamp проверяет адаптер.

`controller.platformOptions.ackEarly = { when: 'now' | 'deadline', statusCode?, body?, headers? }`
ставится в `setQueryData`: `now` подтверждает после разбора, `deadline` — перед предельным сроком.
В отличие от `sendInInit`, turn продолжается и отправляет результат native API.
Голосовые платформы и reply-through-webhook не должны разрешать ранний ack.
`getAckDeadline()` задаёт срок HTTP-подтверждения в мс и не влияет на очередь голосовых платформ:
`getResponseTimeout()` — отдельный контракт. Эффективный срок — минимум из `getAckDeadline()` и `webhookAckTimeout`.
Запас до границы: min(500 мс, 25% срока). Отсчёт начинается до чтения тела.
Позднее разрешение до границы подтверждается немедленно; после границы ранний ack запрещён.
Без срока `deadline` невозможен. Без дескриптора успешного ack по таймеру нет.
HTTP-ответ имеет одного владельца; после ack поздние результаты не отвечают повторно.

`splitDelivery(query)` вызывается после проверки подписи конверта. `null`/`undefined` сохраняют
одиночный путь; массив событий или `{ events, ack? }` включают batch. Все события, включая
асинхронный `setQueryData`, обрабатываются строго последовательно. Ack конверта задаётся явно,
per-event `ackEarly` не управляет HTTP-ответом пачки. Для пустой и быстрой пачки сохраняется
тело/статус/заголовки ack конверта; без него — `200 ok`.

Дедупликация batch выполняется по событиям, без дедупликации конверта: при подписи нужен
стабильный `getDeliveryId(event)`, без подписи ключ — хэш JSON события. Ключи живут час,
до 10 000 записей в процессе: это защита от обычных повторов, не exactly-once.
`BotBadRequestError` означает rejected, служебное событие — skipped; оба исхода запоминаются.
При временной ошибке обработки запись события удаляется. Если провайдер дедупликации
отказал в приёме, событие считается временно недоступным. В обоих случаях обработка
остальных событий продолжается.

| Исход                           | HTTP-поведение                                                               |
| ------------------------------- | ---------------------------------------------------------------------------- |
| Все processed/rejected/skipped  | Ack конверта или 200 ok                                                      |
| Есть retryable, раннего ack нет | 500; адаптер может задать `getRetryResponse(): IWebhookRefusal`              |
| getRetryResponse возвращает 2xx | Сознательный отказ от восстановления через HTTP-повтор                       |
| Ранний ack отправлен            | Ошибка логируется, метрика `umbot_turn_batch_failed`; повтор не гарантирован |

Если протокол требует успешного HTTP-ответа даже при отказе обработки, адаптер выбирает его явно.
Недолговечный ack может потерять событие при падении процесса; долговечная очередь/outbox — отдельная интеграция.
`webhookEvent` с `options: { method, url }` прогоняет ingress так же, как `webhookHandle`: подходит для
serverless-платформ с form-urlencoded и GET-challenge; для запроса без тела допустим `data: null`.
Без `options` остаётся legacy JSON-вход. Early ack,
batch и `splitDelivery` в `webhookEvent` не выполняются — после возврата ответа serverless-процесс может быть
заморожен; эти возможности доступны только в `webhookHandle`.

## Диагностика адаптера

При включённой диагностике контекст доступен как `controller.diagnostics`;
`reportError(stage, error)` сообщает об ошибке без обхода пользовательского payload.
Встроенный `checkSendResult` отмечает успешную отправку в `platformOptions.responseSent`.
При явной ветке «нечего отправлять» адаптер может выставить опциональный
`platformOptions.emptyResponse`; это отличается от отказа API (`sendFailed`).
Политика идентификаторов, minimal/trace и доверенная ошибка — [Диагностика](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/diagnostics).

## Примеры адресации в каркасе CLI

В каркасе `umbot add platform` примеры `editMessage`/`deleteMessage` включаются вместе
с `getSentMessageId`, импортом `IMessageRef` и приведённым рядом `#callApi`.
Настройте адрес и авторизацию по API своей платформы; `Request` ограничивает время запроса.
