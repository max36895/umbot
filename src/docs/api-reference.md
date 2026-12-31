# Справочник API umbot

Справочник описывает публичный API фреймворка: классы, методы, настройки и типы, с которыми
работает автор приложения. Он не заменяет обучение: первый ответ разобран в
[быстром старте](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/getting-started), а
последовательное объяснение концепций — в
[руководстве](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/GUIDE). Сюда обращаются, когда
приложение уже запускается и нужно уточнить сигнатуру метода, значение опции или последствия
настройки.

Документ повторяет путь запроса. Сначала — общая картина: как сообщение доходит до обработчика
и превращается в ответ. Затем — `Bot`, который принимает запросы, и `BotController`, в котором
живёт логика ответа. После — обработчики, выбирающие реакцию на запрос, компоненты ответа,
настройки и хранение данных. Завершают документ справочные материалы: точки входа, транспортный
контракт и ссылки на руководства.

В примерах контроллер текущего запроса называется `ctx`. Внутри собственного класса
контроллера то же состояние доступно через `this`: `ctx` — это экземпляр, который фреймворк
создаёт на каждый запрос. Переменная `bot` в примерах — уже созданный и настроенный
экземпляр `Bot`; фрагменты опускают его инициализацию, потому что она разобрана ниже.

## Содержание

- [Как устроен запрос](#как-устроен-запрос)
- [Основные классы: `Bot` и `BotController`](#основные-классы)
- [Обработка запроса](#обработка-запроса)
- [Компоненты ответа](#компоненты)
- [Настройка приложения](#настройка-приложения)
- [Константы](#константы)
- [Хранение данных](#модели)
- [Схема встроенных таблиц БД](#схема-встроенных-таблиц-бд)
- [Дополнительные классы](#дополнительные-классы)
- [Диагностика](#диагностика)
- [Метрики](#метрики)
- [Точки входа и импорты](#точки-входа-и-импорты)
- [Транспортный контракт](#транспортный-контракт)
- [Примеры использования](#примеры-использования)

## Как устроен запрос

Пользователь отправляет сообщение, платформа вызывает вебхук, а в ответ получает текст,
кнопки или карточку. Между этими событиями umbot проходит одну и ту же последовательность.
Её порядок объясняет, зачем в API два главных класса и где размещать свою логику.

1. **Приём.** `Bot` получает HTTP-запрос в `webhookHandle` (встроенный сервер) или
   `webhookEvent` (serverless), либо сам забирает обновления через `startPolling()`.
   Адаптер платформы проверяет подпись, если она настроена, и распознаёт протокол.
2. **Разбор.** Адаптер заполняет `BotController`: `userId` и `chatId` — кто и куда пишет,
   `userCommand` — текст в нижнем регистре, `eventType` — тип события, `payload` — данные
   нажатой кнопки. Если обязательных полей нет, запрос отклоняется с ошибкой.
3. **Подготовка.** `Bot` загружает `userData` из БД, локального хранилища платформы или
   памяти процесса и выполняет middleware — проверки доступа, лимиты, логирование.
4. **Выбор обработчика.** `BotController.run()` перебирает по порядку: событие `addEvent` →
   активный шаг `addStep` → команда `addCommand`/`addAction` → интент из `intents` →
   fallback-команда `'*'`. Встроенные `welcome` и `help` входят в `intents`: если текст совпал
   с их слотами, они срабатывают раньше fallback. Принудительный `welcome` подставляется после
   fallback — только при `messageId === 0`, когда интент не найден и fallback не зарегистрирован.
   Первое совпадение выигрывает, остальные обработчики не выполняются; после выбранного
   обработчика вызывается `action()`, если тот не вернул `false`.
5. **Ответ.** Обработчик заполняет `ctx.text`, `ctx.buttons`, `ctx.card` или отправляет
   сообщение через API платформы. `Bot` сохраняет изменённый `userData`.
6. **Доставка.** Адаптер получает готовый ответ через `getContent()` и отправляет его:
   телом вебхука (Алиса, Маруся, SmartApp) или отдельным вызовом API (Telegram, VK, MAX,
   Viber). HTTP-ответ вебхука в этом случае — только подтверждение приёма.

Соберём минимальное приложение, в котором видны оба класса и путь от кнопки до ответа.
Контроллер обрабатывает всё, что не перехватили команды, а команда показывает кнопку с
данными товара.

```ts
import { Bot, BotController } from 'umbot';
import { fullPlatforms, FileAdapter } from 'umbot/plugins';

// Класс контроллера: экземпляр создаётся на каждый запрос. Сюда попадает
// запрос, который не перехватили событие, шаг или команда.
class ShopController extends BotController {
    action(intentName: string | null, isCommand?: boolean, isStep?: boolean): void {
        // action() вызывается после любого обработчика — не затираем ответ команды.
        if (isCommand || isStep) {
            return;
        }
        this.text = 'Не понял запрос. Напишите «каталог».';
    }
}

const bot = new Bot();
bot.use(fullPlatforms); // адаптеры всех встроенных платформ
bot.use(new FileAdapter()); // хранение userData между запросами
bot.initBotController(ShopController);
bot.setPlatformParams({ intents: [] }); // интенты не нужны: работают команды

bot.addCommand('catalog', ['каталог'], (_, ctx) => {
    ctx.text = 'Что заказать?';
    // payload сохраняется в кнопке и вернётся с нажатием: action связывает
    // кнопку с обработчиком order, item — данные конкретной кнопки
    ctx.buttons.addBtn('Кофе', null, { action: 'order', item: 'coffee' });
});

const order = bot.defineAction<{ item: string }>('order');
order.handle((data, ctx) => {
    // action из payload отрезан: в data только предмет заказа
    ctx.text = `Оформляю: ${data.item}`;
});

bot.start('0.0.0.0', 3000);
```

Запрос «каталог» находит команду по слоту, нажатие кнопки приходит новым запросом с
`payload` и вызывает действие `order`. Если пользователь напишет «заказ» вместо нажатия
кнопки, запрос дойдёт до `action()` с `intentName`, равным `null`: команда не найдена,
интента с таким именем нет. Такой fallback полезен, чтобы подсказать пользователю
доступные команды вместо молчания.

Полный разбор платформ, middleware и проверки подписи — в
[руководстве](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/GUIDE#как-проходит-запрос).
Здесь важно запомнить разделение обязанностей: `Bot` — один на приложение, `BotController` —
один на запрос, а адаптер платформы не знает о бизнес-логике.

### Результат выполнения

```ts
// Результат обработки запроса
type TRunResult = object | string;
```

`Bot.run()` возвращает то, что сформировал адаптер: строку подтверждения (`'ok'`) или объект
ответа для платформы. Прикладному коду это значение нужно редко: ответ уже доставлен.
`webhookEvent()` оборачивает тот же результат в `IWebhookEventResult` с `statusCode`, `body`
и `headers` — такой формы ждёт serverless-обработчик.

## Основные классы

Приложение строится из двух классов. `Bot` — долгоживущий объект: он хранит конфигурацию,
подключённые адаптеры, команды и очередь запросов. `BotController` живёт один запрос: его
заполняет адаптер, в нём работает обработчик, из него адаптер забирает ответ.

### Bot

`Bot` — точка сборки приложения. Он регистрирует платформы, БД и middleware, хранит команды
и шаги, запускает HTTP-сервер или polling и передаёт каждый запрос контроллеру. Создавайте
один экземпляр на процесс: у каждого `Bot` свой `AppContext`, поэтому два экземпляра в одном
процессе не делят настройки и реестры.

Дальше — запуск, приём запросов, проверки перед обработкой и исходящие операции; сводка
методов с сигнатурами — в конце раздела.

```ts
import type { IPlatformData, IUserData, TAppType, TBotControllerClass } from 'umbot';

// Сигнатура конструктора: тип платформы и класс контроллера оба опциональны.
// Генерики задают форму userData и локального состояния платформы.
declare class Bot<
    TUserData extends IUserData = IUserData,
    TPlatformState extends IPlatformData = IPlatformData,
> {
    constructor(type?: TAppType, botController?: TBotControllerClass<TUserData, TPlatformState>);
}
```

`type` жёстко задаёт платформу для всех запросов и отключает автоопределение; обычно оставляйте
`undefined`, чтобы платформа определялась по запросу. `botController` — класс контроллера
(то же, что `initBotController`). Все методы, кроме перечисленных ниже с другим возвращаемым
значением, возвращают `this` — вызовы можно объединять в цепочку.

#### Минимальный набор для запуска

Перед регистрацией команд приложение настраивают: выбирают режим, подключают платформы и
хранилище, передают конфигурацию и параметры. Порядок важен: режим `strict_prod` влияет на
проверку регулярных выражений в момент регистрации, а конфигурация — на то, куда писать
логи и как хранить `userData`. Без вызова `setAppMode` режим выбирается по `NODE_ENV`:
`production` — `strict_prod`, иначе `dev`.

```ts
import { Bot } from 'umbot';
import { fullPlatforms, FileAdapter } from 'umbot/plugins';

const bot = new Bot();
bot.setAppMode('strict_prod'); // проверять регулярки и запрещать опасные шаблоны
bot.use(fullPlatforms); // без адаптеров запрос не распознается
bot.use(new FileAdapter()); // userData переживёт перезапуск процесса
bot.setAppConfig({
    json: './data', // файлы БД и временные данные
    error_log: './errors', // error.log и warn.log
    isLocalStorage: false, // состояние хранит БД, а не платформа
});
bot.setPlatformParams({
    intents: [], // отключает встроенные welcome/help; без поля умолчания остаются
    welcome_text: 'Привет!', // запасной ответ на первый запрос
    help_text: 'Напишите «каталог»',
});
bot.start('0.0.0.0', 3000);
```

Контроллер (`initBotController`) и команды (`addCommand`) для запуска не обязательны. Без
них приложение ответит `welcome_text`, `help_text` или `empty_text` — этого достаточно,
чтобы проверить вебхук и подключение платформы, а затем добавлять логику постепенно.

Если БД не подключать, включите `isLocalStorage: true`: платформы с локальным состоянием
сохранят `userData` у себя, остальные будут держать его в памяти процесса (`memorySession`).
Память теряется при перезапуске и не разделяется между репликами — для рабочего приложения
подключите БД. Подробнее — в
[конфигурации](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/configuration#хранение-данных-пользователей).

#### Упрощённый запуск: `run()` из `umbot/build`

Если не нужен доступ к промежуточным шагам настройки, используйте `run()`. Она собирает
`Bot` по описанию, подключает плагины и запускает выбранный режим.

```ts
import { run } from 'umbot/build'; // TMode = 'dev' | 'dev-online' | 'prod'
import { BotController } from 'umbot';
import { fullPlatforms, FileAdapter } from 'umbot/plugins';

class MyController extends BotController {
    action(): void {
        this.text = 'Готово.';
    }
}

run(
    {
        appConfig: { isLocalStorage: true },
        appParam: { intents: [{ name: 'bye', slots: ['пока'] }] },
        controller: MyController,
        plugins: [fullPlatforms, new FileAdapter()],
        logic: (bot) => {
            // Регистрация команд выполняется до старта сервера.
            bot.addCommand('ping', ['пинг'], (_, ctx) => {
                ctx.text = 'понг';
            });
        },
    },
    'prod', // 'dev' запускает BotTest, 'dev-online' — сервер в dev-режиме
    '0.0.0.0',
    8080,
);
// run(config, mode: TMode = 'prod', hostname = 'localhost', port = 3000)
```

`controller` — класс контроллера, `plugins` — массив плагинов. Если `plugins` не передан,
`run` подключает `fullPlatforms` (когда платформы ещё не зарегистрированы) и адаптер БД:
`MongoAdapter`, когда задан `appConfig.db.host`, иначе `FileAdapter`. Если `plugins` передан
(даже пустым массивом), автоподключения нет — все плагины, включая платформы, задаёт массив.
`DB_HOST` из окружения попадает в `appConfig.db` при настроенном `env`; без него одного
`DB_HOST` недостаточно.

`logic` вызывается после настройки конфигурации и до подключения плагинов: здесь
регистрируют команды, шаги и события. Если `logic` уже зарегистрировала платформы,
`fullPlatforms` не подключается. В режиме `'dev'` сервер не запускается — `run` передаёт управление
локальному тесту `BotTest`.

#### Приём запросов: сервер, polling и serverless

Способ приёма зависит от того, где работает приложение. Встроенный сервер удобен для
развёртывания на своей машине или в контейнере: `start()` поднимает HTTP-сервер и сам
вызывает `webhookHandle` для каждого запроса. Если вебхук уже обслуживает Express, Fastify
или другой фреймворк, передайте ему `webhookHandle` как обработчик маршрута. В serverless
платформе (Yandex Cloud Functions, AWS Lambda) HTTP-запрос приходит объектом, а не парой
`IncomingMessage`/`ServerResponse` — для неё есть `webhookEvent`.

```ts
import express from 'express';
import { Bot } from 'umbot';

const app = express();
const bot = new Bot();

// webhookHandle сам читает тело запроса: express.json() до него не подключайте,
// иначе парсер заберёт поток и разбор останется без данных.
app.post('/webhook', (req, res) => bot.webhookHandle(req, res));
app.listen(3000);
```

`bot.start()` отвечает на `GET /health`: `200` и JSON `{ status: 'ok', timestamp }`. Остальные
не-POST запросы к webhook-пути получают `404`: GET-пробы мониторинга видят «метод не
поддерживается» вместо ошибки разбора тела. При встраивании `webhookHandle()` в свой сервер
маршрут `/health` настраивает приложение. GET-challenge (подтверждение вебхука Slack и подобных)
обрабатывается только ingress-путём — методом `handleIngress` адаптера или через `webhookEvent`
с опцией `{ method, url }`.

`startPolling()` — альтернатива вебхуку для Telegram, VK и MAX: приложение само запрашивает
обновления и не требует публичного адреса. Один способ исключает другой — одновременно
вебхук и polling для одной платформы не включают. Остановка (`stopPolling()`, `close()`)
дожидается уже полученных обновлений.

`close()` завершает приём, дожидается принятых запросов, асинхронных `responseCb` и
`destroy()` плагинов, затем закрывает БД. При вызове очищаются реестры команд, шагов и форм;
общий для процесса кэш `Text` при программном `close()` не сбрасывается. После `close()` создайте новый экземпляр `Bot`.
Явный вызов `clearUse()` отключает БД сразу. При [замене адаптера](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/dbAdapter#контракт-адаптера)
бот не переносит `userData` выполняющегося запроса в новую БД.

#### Проверка выбранной команды: `beforeCommand`

`bot.beforeCommand(check, platform?)` принимает `TBeforeCommandCb`:
`(ctx, commandName) => boolean | Promise<boolean>` и возвращает `() => void` для отписки.
Команда определяется один раз; проверка предшествует callback и `action()`.
Отказ или ошибка останавливают обработку без fallback. Синхронная проверка не создаёт промис.
Полный контракт и готовая политика
`commandPermissionGuard` — [middleware](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/middleware#проверки-перед-командами-beforecommand).

Отличие от middleware принципиальное: middleware выполняется до поиска команды и не знает,
что именно выбрано. `beforeCommand` получает имя команды — по нему удобно строить политику
«эту команду этому пользователю нельзя», не разбирая текст запроса повторно.

```ts
// Запрет админ-команд всем, кроме перечисленных пользователей.
declare const adminIds: ReadonlySet<string>;

// Отказ не ищет другую команду и не вызывает fallback — запрос просто завершается.
bot.beforeCommand((ctx, commandName) => {
    if (commandName !== 'admin') return true;
    return adminIds.has(String(ctx.userId));
});
```

<a id="хуки-вокруг-turn-onturn"></a>

#### Хуки вокруг turn: `onTurn`

`bot.onTurn(hooks)` подписывает обработчики на стадии обработки запроса, которые недоступны
обычному middleware. Turn — один цикл обработки: от приёма запроса и загрузки `userData` до
сохранения состояния и освобождения очереди. Хуки одной стадии выполняются в порядке
регистрации; синхронный хук не создаёт промис, асинхронный дожидается завершения. Ошибка
хука логируется и не влияет на ответ. Возвращается идемпотентная отписка.

```ts
const off = bot.onTurn({
    beforeTurn: (hook) => {}, // userData загружены, NLU/middleware ещё не выполнялись
    afterHandler: (hook) => {}, // handler завершён: hook.outcome — ok/skipped/error
    afterResponse: (hook) => {}, // ответ адаптера сформирован: hook.content
    afterSave: (hook) => {}, // результат сохранения доступен в hook.outcome, очередь ещё не освобождена
});
```

Состав подписок фиксируется на входе turn: `onTurn`/отписка во время обработки действуют со
следующего запроса, начатый turn завершает стадии прежним набором. Для служебного события без
`addEvent` (`eventHandlersOnly`) хуки получают сокращённый turn без middleware и userData:
`beforeTurn → afterHandler(skipped) → afterResponse('ok') → afterSave(skipped)`.

Контекст хука содержит `stage`, `controller`, `platform`, `conversationKey` и `durationMs`;
поля `outcome`, `error`, `content` зависят от стадии. Подробное описание гарантий и порядка —
в [middleware.md](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/middleware#хуки-вокруг-всего-turn).

<a id="сообщения-вне-ответа-send-broadcast-connect"></a>

#### Сообщения вне ответа: `send`, `broadcast`, `connect`

Ответ на входящее сообщение — это `ctx.text`/`ctx.buttons` в обработчике. Написать
пользователю **первым** (уведомление сопернику, напоминание, рассылка) можно только на
чат-платформах — Telegram, VK, MAX, Viber; Алиса, Маруся и SmartApp сообщения без запроса
не принимают, и `send` для них возвращает `false`. Отправка адресуется парой «платформа +
id получателя», поэтому храните их вместе в своей БД.

```ts
// Сообщение для send/broadcast без сборки контроллера
interface ISendMessage {
    text: string;
    tts?: string;
    buttons?: (string | ISendButton)[]; // строка — обычная кнопка с этим текстом
}

interface ISendButton {
    title: string;
    url?: string;
    payload?: TButtonPayload; // например, action.payload(data) из defineAction
    options?: IButtonOptions;
}

interface IBroadcastOptions {
    // после каждой отправки: прогресс, отметка в БД; ошибка в нём не прерывает рассылку
    onResult?: (userId: string | number, ok: boolean) => void | Promise<void>;
}

interface IBroadcastResult {
    sent: (string | number)[]; // доставлено
    failed: (string | number)[]; // не доставлено: заблокировал бота, неверный id, сбой сети
}
```

```ts
import type { Bot } from 'umbot';
import { T_TELEGRAM } from 'umbot/plugins';

async function notifyOpponent(bot: Bot, opponentId: number): Promise<void> {
    // Одному пользователю — из обработчика другого пользователя или из скрипта.
    // false — не доставлено: соперник заблокировал бота, истёк токен, сеть.
    const ok = await bot.send(opponentId, { text: 'Ваш ход', buttons: ['Сдаться'] }, T_TELEGRAM);
    if (ok === false) {
        // отметьте недоставку в своей БД, чтобы повторить позже
    }
}

async function announce(bot: Bot, userIds: number[]): Promise<void> {
    // Многим — с лимитом платформы (Telegram 30 сообщений/с, VK 20, MAX 30).
    // Ошибка одного получателя не прерывает рассылку: итог — в sent/failed.
    const { failed } = await bot.broadcast(userIds, 'Вышел новый выпуск', T_TELEGRAM);
    if (failed.length > 0) {
        // failed — заблокировавшие бота или удалённые аккаунты
    }
}
```

- `userId` — тот же id, что `ctx.userId` в обработчиках этой платформы (храните его вместе с
  платформой).
- `send` адресует личный диалог и не наследует тему: `threadId` контроллера текущего запроса
  сбрасывается. Для отправки в тему форума используйте `sendTo({ platform, chatId, threadId })`.
- Карточки и звуки отправляет собранный контроллер: передайте его вторым аргументом
  `bot.send()` или верните из фабрики `broadcast`.
- Вне HTTP-сервера (задача cron, скрипт) сначала вызовите `await bot.connect()`, если нужна
  БД, и в конце `await bot.close()`. Готовый скрипт — в рецептах, «Рассылка по расписанию»;
  где запускать такие задачи — в
  [Развертывании](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/deployment#фоновые-задачи-cron-таймеры-рассылки).

Подробности о доставке, лимитах и очереди отправки — в
[Интеграции с платформами](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/platform-integration#ответы-без-входящего-запроса).

#### Адресация сообщений: `sendTo`, `replyTo`, `editMessage`, `deleteMessage`

Сохраняйте в `IMessageRef` адрес (`chatId` или `userId`). Без него `editMessage` и `deleteMessage` отклоняют запрос с `BotBadRequestError`.

`send` адресует только пользователя. Когда нужен полный адрес — чат, группа, тема — и работа
с уже доставленным сообщением, используйте связку `IMessageDestination` → `IMessageRef`.
В обработчике текущего запроса адрес можно не собирать: `bot.sendTo(ctx, …)`,
`bot.typing(ctx)`, `bot.streaming(ctx)` принимают контроллер и сами адресуют чат диалога
(в группе — чат, а не личку отправителя).

```ts
interface IMessageDestination {
    platform: TAppType;
    userId?: string | number; // получатель личного диалога
    chatId?: string | number; // адрес чата/группы в пространстве имён адаптера
    threadId?: string | number; // адрес темы внутри чата, если адаптер поддерживает
}

interface IMessageRef extends IMessageDestination {
    messageId: string | number; // идентификатор сообщения на платформе
    messageIdScope?: 'platform' | 'conversation'; // без поля — platform; conversation ограничивает ID чатом
}
```

Адрес берётся только из первого аргумента: контроллер, переданный содержимым, свою тему
(`threadId`) в адрес не передаёт. Если тема нужна, укажите её в объекте адреса или передайте
контроллер первым аргументом — тогда адрес берётся из его `chatId`/`threadId`.

При цитировании `bot.replyTo()` переносит `messageId` и `messageIdScope` в
`controller.platformOptions.replyToMessageId`/`replyToMessageIdScope` на один вызов: второе поле
говорит адаптеру, глобальный это ID или ID внутри диалога (VK `conversation_message_id`). После
отправки поля восстанавливаются, поэтому следующее сообщение не цитирует старое.

```ts
import type { Bot, BotController, IMessageRef } from 'umbot';
import { T_TELEGRAM } from 'umbot/plugins';

async function sendMenu(bot: Bot, ctx: BotController): Promise<void> {
    // Отправка в конкретный чат: ссылка сохраняется для будущего edit.
    // null — адаптер не подключён или отправка отклонена, причина в логе
    const ref = await bot.sendTo({ platform: T_TELEGRAM, chatId: -100123456 }, 'Меню');
    if (!ref) return;
    // ref — плоский JSON: переживает рестарт и хранится в userData
    ctx.userData.menuRef = ref;
}

async function refreshMenu(bot: Bot, ctx: BotController): Promise<void> {
    // Другой запрос (или процесс) читает ссылку и перерисовывает сообщение
    const ref = ctx.userData.menuRef as IMessageRef | undefined;
    if (!ref) return;
    await bot.editMessage(ref, 'Обновлённое меню');
}

async function replyAndDelete(bot: Bot, ref: IMessageRef): Promise<void> {
    // Цитирование работает в Telegram, VK и MAX; Viber отправит без него и предупредит.
    await bot.replyTo(ref, 'Готово');
    // Удаление: false — не удалось (сообщение уже удалено, нет прав)
    const deleted = await bot.deleteMessage(ref);
    if (!deleted) {
        // причина в логе
    }
}
```

- `sendTo`/`editMessage` принимают контроллер как содержимое — для карточек, звуков и другого
  содержимого, которое не умещается в `{ text, buttons }`. `deleteMessage` принимает только
  ссылку `IMessageRef`.
- Неподдерживаемая платформой операция `editMessage`/`deleteMessage`/`ephemeral` бросает
  `BotUnsupportedError` — молчаливого успеха нет; `null`/`false` означает «платформа
  попыталась, но не смогла» (сеть, отказ API — причина в логе). `replyTo` на платформе без
  нативного цитирования (Viber) отправляет обычное сообщение и один раз предупреждает в лог.
- Если адаптер резолвит адрес при отправке (Slack: `sendTo({ userId })` открывает DM), он
  уточняет его опциональным `getSentMessageRef`: ссылка получает фактический
  `chatId`/`threadId`, и `editMessage` находит сообщение. Без метода адрес остаётся тем, что
  передан в `sendTo()`.
- В обработчике текущего запроса адрес готовым объектом даёт `ctx.messageRef` — типичный
  сценарий: перерисовать сообщение с кнопками после нажатия callback-кнопки.
- Матрица поддержки edit/delete/reply по платформам — в
  [Интеграции с платформами](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/platform-integration).

<a id="скрытые-ephemeral-ответы-ephemeral"></a>

#### Скрытые (ephemeral) ответы: `ephemeral`

Скрытый ответ видит только его получатель, а не весь канал (Slack-style ephemeral, Discord
interaction followup с флагом `EPHEMERAL`). Операция существует на платформах с нативной
скрытостью: адаптер реализует capability `sendEphemeral`. Встроенный Telegram поддерживает
эту возможность с Bot API 10.2 (поле параметров — с 10.3) — для текста и inline-клавиатуры
(`sendMessage` с `ephemeral_message_parameters`); альбомы/карточки и звуки скрыто не
отправляются, а не уходят публично. VK, MAX, Viber и голосовые платформы такого API не
имеют; для них контракт предназначен пользовательским адаптерам (см.
[адаптер платформы](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/platformAdapter)).

```ts
// Проактивное скрытое сообщение автору запроса в общем канале.
// Получатель — пользователь (в приоритете адреса), чат/тред — контекст канала.
bot.addCommand('code', ['код'], async (_, ctx) => {
    await bot.ephemeral(ctx, 'Ваш секретный код: 42');
});

// Скрытый ответ на текущий запрос — флагом в теле вебхука
bot.addCommand('secret', ['секрет'], (_, ctx) => {
    // Флаг читает адаптер: с capability ответ уйдёт скрыто
    ctx.platformOptions.ephemeral = true;
    ctx.text = 'Это видите только вы';
});
```

- Платформа без capability: `bot.ephemeral()` бросает `BotUnsupportedError` — скрытый ответ
  сознательно НЕ заменяется публичным, молчаливая деградация видимости была бы утечкой. Если
  публичная отправка допустима, вызовите `bot.sendTo()` сами.
- Флаг `platformOptions.ephemeral` на пути синхронного ответа: адаптер с capability отправляет
  ответ скрыто; без capability отказать платформе нельзя (вебхук ждёт корректное тело),
  поэтому ответ уходит публично, а ядро пишет предупреждение в лог — один раз на платформу за
  жизнь процесса. Не передавайте через флаг чувствительные данные на платформе без
  `sendEphemeral`.
- Telegram при флаге и карточках/звуках не отправляет их публично: ответ помечается
  недоставленным (`sendFailed`), а причина пишется в лог.
- Поля `ephemeral_message_parameters` (`receiver_user_id`, `callback_query_id`,
  `replace_callback_query_message`) описаны типом `ITelegramEphemeralMessageParameters`
  из `umbot/plugins`; он же — в `ITelegramParams` для прямых вызовов `TelegramRequest`.

<a id="typing-и-обновляемый-ответ-typing-streaming"></a>

#### Typing и обновляемый ответ: `typing`, `streaming`

Долгая подготовка ответа (LLM-генерация, медленные внешние API) без обратной связи выглядит
как зависание. Два метода решают эту задачу: `bot.typing()` показывает «печатает» разово,
`bot.streaming()` собирает поток текста в одно обновляемое сообщение вместо сообщения на каждый
токен — иначе платформа быстро упрётся в rate limit. Если финальный текст не влезает в лимит
платформы, `finish()` доставляет его частями.

```ts
interface IStreamingReplyOptions {
    updateIntervalMs?: number; // 2000 — как часто платформа видит изменения (правка не чаще)
    typing?: boolean; // true — «печатает», пока первое сообщение не отправлено
    signal?: AbortSignal; // отмена: новые эффекты после срабатывания не выполняются
}
```

`updateIntervalMs: 0` обновляет сразу, отрицательное и `NaN` дают 2000, а `Infinity` и значения
больше предела таймера Node (2^31−1 мс) ограничиваются этим пределом — промежуточных правок не
будет до `finish()`.

```ts
import type { Bot, BotController } from 'umbot';

declare function loadForecast(): Promise<string>;

async function answerWithTyping(bot: Bot, ctx: BotController): Promise<void> {
    // Разовый индикатор: контроллер запроса как адрес. Платформа без sendTyping
    // вернёт false — для адреса из обработки запроса метод не бросает
    await bot.typing(ctx);
    ctx.text = await loadForecast();
}

declare function generateAnswer(prompt: string): AsyncIterable<string>;

async function streamAnswer(bot: Bot, ctx: BotController): Promise<void> {
    // Поток LLM-ответа: один пост + правки не чаще updateIntervalMs.
    // Адрес — из контроллера текущего запроса (чат диалога, не отправитель)
    const stream = bot.streaming(ctx);
    for await (const chunk of generateAnswer(ctx.userCommand ?? '')) {
        stream.append(chunk); // синхронно, не бросает; правки идут фоном по цепочке
    }
    const ref = await stream.finish(); // ошибка финальной отправки прилетает сюда
    if (ref === null) {
        // платформа не вернула ID сообщения (например, голосовая) — это норма
    }
}
```

- `StreamingReply`: `append(chunk)` добавляет текст, `update(text)` заменяет целиком
  (прогресс «шаг 2 из 5»), `finish()` доставляет последний текст и возвращает `IMessageRef`,
  если платформа вернула ID сообщения, `stop()` останавливает без финальной отправки.
- Финальный текст длиннее лимита платформы `finish()` делит на несколько сообщений, если
  адаптер сообщает безопасный лимит через `getMessageTextLimit()`. Первый кусок правит уже
  доставленное сообщение (или становится первым постом), остальные уходят следом; возвращается
  ссылка на первое сообщение. Встроенные адаптеры сообщают лимит: Telegram 4096, VK 4096,
  MAX 4000, Viber 7000. Telegram с включённым `telegram_parse_mode` лимит не сообщает: разрез
  ломает HTML/Markdown-сущность, поэтому текст обрезается как обычный ответ.
- Промежуточный текст по-прежнему обрезается лимитом платформы: чат видит последнюю версию,
  а полный хвост доставляется на `finish()` частями.
- Чат-платформа без capability `editMessage` (например, Viber) работает в buffered fallback:
  текст копится и уходит в `finish()` одним или несколькими сообщениями по лимиту; индикатор
  «печатает» работает, если у адаптера есть `sendTyping`.
- Для Алисы, Маруси и SmartApp вызовите `bot.streaming(ctx)` и дождитесь `finish()` до конца
  обработчика. Буфер становится `ctx.text` текущего ответа, адаптер формирует озвучку штатным
  способом. Ссылки на сообщение у такого ответа нет, поэтому `finish()` возвращает `null`.
  У стороннего адаптера с capability `editMessage` действует режим отправки с правками.
- Отмена (`signal`/`stop()`) гасит «печатает» и прекращает новые эффекты; уже доставленный
  текст остаётся у платформы. Промежуточный отказ правки (в том числе rate limit) пишется в
  лог и не роняет поток — полный текст уйдёт позже. После серии отказов пауза между
  фоновыми попытками растёт экспоненциально (до 60 с); если адаптер сообщил `retryAfterMs`
  через `IPlatformOperationOutcome` или бросил `BotPlatformError`, следующая фоновая попытка
  ждёт не раньше указанного времени.
- Отказ финальной правки или отправки (включая часть длинного ответа) `finish()` бросает
  `BotPlatformError`: вызывающий код узнаёт, что текст не доставлен, а не получает ссылку
  молча. `null` возвращается, если платформа не сообщила ID (голосовые, WeChat/Slack),
  поток остановлен или пуст.
- Индикатор `typing` и индикатор внутри `streaming` используют capability `sendTyping`
  (Telegram, VK и MAX). Эффект недолговечен (~5 с), поэтому `streaming` обновляет его сам.
- Чтобы «печатает» показывалось само на каждом запросе, включите `autoTyping: true` в
  конфигурации: ядро показывает индикатор при приёме запроса в обработку — до middleware и
  бизнес-логики. Без опции «печатает» — только руками разработчика (`bot.typing`/`bot.streaming`).

<a id="ошибки-платформ-botplatformerror"></a>

#### Ошибки платформ: `BotPlatformError`

Исходящие операции отличают категорию отказа сравнением `kind` — без разбора текстов
ошибок каждой платформы. Адаптер может бросить `BotPlatformError` из
`editMessage`/`deleteMessage`, и она всплывёт через `bot.sendTo`/`editMessage`/`deleteMessage`.
Это опциональная типизация: встроенные адаптеры сохраняют контракт `null`/`false` (причина в
логе), а `getContent` не бросает на отказ API — иначе платформа повторит доставку вебхука.
`editMessage` принимает необязательный `IPlatformOperationOutcome`: адаптер пишет туда ошибку,
если API отказал, но вернул `null`. `StreamingReply` берёт оттуда `retryAfterMs`. Собрать ошибку
из последнего ответа HTTP-клиента помогают `TelegramRequest.getPlatformError()` и
`MaxRequest.getPlatformError()`. Эти клиенты, `VkRequest` и `Request` хранят состояние одного запроса —
создавайте экземпляр на операцию и не делите его между параллельными вызовами; свой клиент на
`Request.send()` собирает ошибку через `platformErrorFromRequest(res, { platform, action })`.

```ts
interface IBotPlatformErrorOptions {
    kind: TBotPlatformErrorKind; // 'auth' | 'permission' | 'rate_limit' | 'unsupported'
    // | 'network' | 'bad_request' | 'server' | 'unknown'
    platform?: string; // 'telegram', 'vk', …
    action?: string; // метод API платформы ('sendMessage', 'messages.send')
    nativeCode?: string | number; // нативный код ошибки платформы
    retryAfterMs?: number; // пауза повтора (rate_limit)
    cause?: unknown; // исходная ошибка HTTP-клиента
}
```

```ts
import { setTimeout as delay } from 'node:timers/promises';
import { BotPlatformError, type Bot } from 'umbot';
import { T_VK } from 'umbot/plugins';

async function sendToVk(bot: Bot, chatId: number, text: string): Promise<void> {
    try {
        await bot.sendTo({ platform: T_VK, chatId }, text);
    } catch (error) {
        // Повторяем только rate limit: пауза из ответа платформы, не наша догадка.
        // Остальные отказы — на усмотрение вызывающего кода
        if (!(error instanceof BotPlatformError) || error.kind !== 'rate_limit') throw error;
        await delay(error.retryAfterMs ?? 1000);
        await bot.sendTo({ platform: T_VK, chatId }, text);
    }
}
```

- `retryable` — временный ли отказ (network/server/rate_limit — да;
  auth/permission/bad_request/unsupported — нет). Нативная причина сохраняется в
  `nativeCode`/`cause`/`message`: терять её при нормализации нельзя.
- Помощник адаптеров и прямых вызовов API — `platformErrorFromRequest(res, { platform, action })`
  классифицирует неуспешный `IRequestSend` (HTTP-статус, `retry_after` из тела 429, сетевой
  сбой). Старые `null`/`false`-результаты не заменены исключениями — миграция не требуется.

#### Координация между инстансами: `setCoordination`

Дедупликация доставок и очередь разговоров по умолчанию живут в памяти процесса: при
нескольких репликах повтор вебхука может обработаться дважды, а запросы одного разговора —
пойти параллельно. Для общего хранилища подключите внешние `IDeliveryDedup` и `ITurnQueue`.

```ts
// Реализации контрактов поверх общего хранилища (Redis, БД) — ваши
declare function createRedisDeliveryDedup(): IDeliveryDedup;
declare function createRedisTurnQueue(): ITurnQueue;

bot.setCoordination({
    deliveryDedup: createRedisDeliveryDedup(),
    turnQueue: createRedisTurnQueue(),
});
```

`null` возвращает встроенную in-memory реализацию. Вызывать до первого запроса: если запрос
уже обрабатывался или начат `close()`, метод бросает `Error` — замена во время работы
потеряет ожидающие задачи и соединения. В пакете реализаций нет; готовые — официальные пакеты
[`umbot-redis-coordination`](https://github.com/max36895/umbot-redis-coordination) и
[`umbot-db-coordination`](https://github.com/max36895/umbot-db-coordination). Контракт и
требования к провайдеру описаны в
[Развёртывании](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/deployment), раздел
«Несколько инстансов и координация».

Типы значений этих контрактов тоже экспортируются из `umbot`: `IDeliveryHandle`,
`IDeliveryResponse`, `IDuplicateDelivery` и `TDeliveryAcceptance`. Они нужны, если вы пишете
свою реализацию `IDeliveryDedup` или обёртку над ней.

| Тип                 | Метод/поле                               | Назначение                                                                                   |
| ------------------- | ---------------------------------------- | -------------------------------------------------------------------------------------------- |
| `IDeliveryDedup`    | `accept(adapter, query, body, signal?)`  | Регистрация доставки: дескриптор, готовый ответ повтора или `null` (адаптер не даёт ID)      |
|                     | `acceptEvent(adapter, event, signal?)`   | То же для события batch-конверта                                                             |
|                     | `setDeliveryAck(delivery, ack)`          | Сохранить разрешённый ранний ack; `delivery: null` можно игнорировать                        |
|                     | `finish(delivery, processed, response?)` | Исход и ответ платформе; `response` сохраняется для повтора, `null` — ответ невоспроизводим  |
|                     | `destroy?()`                             | Освободить соединения при `bot.close()`                                                      |
| `ITurnQueue`        | `run(context, task)`                     | Выполнить задачу по режиму `context.mode`; `task(release)` вызывает `release` ровно один раз |
|                     | `drain()` / `destroy?()`                 | Дождаться локальных задач / освободить ресурсы при `bot.close()`                             |
| `ITurnQueueContext` | `mode`, `maxWait`, `maxQueue`            | Режим и пределы; для голосовых платформ уже приведены к `'wait'` и половине срока            |
|                     | `platform`, `sessionKey`                 | Платформа и ключ разговора запроса                                                           |
|                     | `busyResponse`, `appContext`             | Тело подтверждения для `drop`/`serial`/`latest` и логгер/метрики                             |

#### Методы

Ниже — сводка публичных методов с сигнатурами. Подробности, порядок вызова и последствия
ошибок — в подразделах выше. Методы сгруппированы по задачам: настройка и жизненный цикл,
регистрация обработчиков, исходящие операции.

**Настройка и жизненный цикл**

| Метод                    | Параметры                                                                                                                                              | Возвращаемое значение          | Описание                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| setAppConfig             | config: Partial\<IAppConfig\>                                                                                                                          | Bot                            | Установка конфигурации приложения                                                                                                                                                                                                                                                                                                                                                                         |
| setCoordination          | providers: ICoordinationProviders \| null (`{ deliveryDedup?, turnQueue? }`)                                                                           | Bot                            | Внешняя дедупликация доставок и очередь разговоров для нескольких реплик/serverless; `null` возвращает in-memory. Вызывать до первого запроса                                                                                                                                                                                                                                                             |
| setAppMode               | mode: TAppMode (`'dev' \| 'prod' \| 'strict_prod'`)                                                                                                    | Bot                            | Режим работы: `dev` — подробные логи, `prod` — совместимость, `strict_prod` — опасные слоты отбрасываются с ошибкой в лог (команда работает по оставшимся; если опасны все — не регистрируется). Вызывать до регистрации команд; без вызова — по `NODE_ENV`                                                                                                                                               |
| setPlatformParams        | params: Partial\<IAppParam\>                                                                                                                           | Bot                            | Установка параметров платформы (недостающие поля остаются прежними)                                                                                                                                                                                                                                                                                                                                       |
| initBotController        | controller: TBotControllerClass                                                                                                                        | Bot                            | Подключение класса контроллера                                                                                                                                                                                                                                                                                                                                                                            |
| use                      | три перегрузки: `use(fn: MiddlewareFn)`, `use(platform: TAppType, fn: MiddlewareFn)`, `use(plugin: TPlugin)`                                           | Bot                            | Подключение middleware (глобально или для платформы) или плагина                                                                                                                                                                                                                                                                                                                                          |
| clearUse                 | -                                                                                                                                                      | Bot                            | Удаление всех платформ, плагинов, middleware, хуков `onTurn` и проверок `beforeCommand`                                                                                                                                                                                                                                                                                                                   |
| setCustomCommandResolver | resolver: TCommandResolver                                                                                                                             | Bot                            | Установка кастомного резолвера команд                                                                                                                                                                                                                                                                                                                                                                     |
| setCommandGroupMode      | mode: TCommandGroupMode                                                                                                                                | Bot                            | Режим группировки RegExp                                                                                                                                                                                                                                                                                                                                                                                  |
| setPlatformResolver      | resolver: TPlatformResolver                                                                                                                            | Bot                            | Установка функции определения платформы                                                                                                                                                                                                                                                                                                                                                                   |
| setLogger                | logger: ILogger \| null                                                                                                                                | Bot                            | Установка кастомного логгера (`null` — вернуться к встроенному)                                                                                                                                                                                                                                                                                                                                           |
| onTurn                   | hooks: ITurnHooks (`{ beforeTurn?, afterHandler?, afterResponse?, afterSave? }`)                                                                       | () => void                     | Хуки вокруг всего turn: до/после handler'а, формирования ответа и сохранения. Возвращает идемпотентную отписку; ошибка хука не влияет на ответ                                                                                                                                                                                                                                                            |
| onDiagnostic             | handler: (event: ISafeDiagnosticEvent) => void \| Promise\<void\>                                                                                      | () => void                     | Подписка на события диагностики (при `diagnostics.enabled: true`); возвращает идемпотентную отписку                                                                                                                                                                                                                                                                                                       |
| onError                  | handler: (report: IErrorReport) => void \| Promise\<void\>                                                                                             | () => void                     | Подписка на отчёты об ошибках без замены стандартной обработки ответа                                                                                                                                                                                                                                                                                                                                     |
| onSlowRequest            | handler: (report: ISlowReport) => void \| Promise\<void\>                                                                                              | () => void                     | Подписка на запросы длиннее `diagnostics.slowRequestMs`                                                                                                                                                                                                                                                                                                                                                   |
| beforeCommand            | check: TBeforeCommandCb, platform?: string                                                                                                             | () => void                     | Проверка после выбора команды, до callback и action; только true разрешает запуск. Отказ завершает обработку без fallback                                                                                                                                                                                                                                                                                 |
| getAppContext            | -                                                                                                                                                      | AppContext                     | Получение контекста приложения                                                                                                                                                                                                                                                                                                                                                                            |
| setContent               | content: TBotContent (`object \| string \| null`)                                                                                                      | void                           | Установка содержимого запроса (для тестирования)                                                                                                                                                                                                                                                                                                                                                          |
| run                      | appType?: TAppType \| null, content?: string \| object \| null, auth?: TBotAuth, clientIp?: string                                                     | Promise\<TRunResult\>          | Обработка входящего запроса. `appType`, `content` и `auth` по умолчанию `null`, `clientIp` — `undefined`. Без `content` (и без `setContent()`) запрос отклоняется `BotBadRequestError`: параметры по умолчанию не делают пустой вызов валидным. `clientIp` доступен middleware через `ctx.platformOptions.clientIp`                                                                                       |
| webhookHandle            | req: IncomingMessage, res: ServerResponse, responseCb?: TBotResponseCb                                                                                 | Promise\<void\>                | Обработчик HTTP-запроса (для Express/Fastify интеграции)                                                                                                                                                                                                                                                                                                                                                  |
| webhookEvent             | data: string \| Buffer \| object \| null, headers?: Record\<string, unknown\>, clientIp?: string, options?: IWebhookEventOptions (`{ method?, url? }`) | Promise\<IWebhookEventResult\> | Обработка события serverless-платформы с проверкой подписи вебхука. Ingress (`handleIngress`) для POST включается автоматически, если его реализует хотя бы один адаптер; `options` нужны для GET-challenge и URL-маршрутов. Без `options`, если платформа распознана, её адаптер реализует `handleIngress`, но ingress не принял запрос, возвращается `500`. Возвращает `{ statusCode, body, headers? }` |
| start                    | hostname?: string, port?: number, responseCb?: TBotResponseCb                                                                                          | Server                         | Запуск HTTP-сервера (возвращает экземпляр Server)                                                                                                                                                                                                                                                                                                                                                         |
| startPolling             | options?: IPollingOptions (`{ platforms?: TAppType[] }`)                                                                                               | Promise\<void\>                | Запуск long polling (Telegram, VK, MAX) вместо вебхука. Промис выполняется после остановки; отклоняется, если ни один адаптер не поддерживает polling, начат `close()` или все платформы не смогли получать обновления (невалидный токен и т.п.)                                                                                                                                                          |
| stopPolling              | -                                                                                                                                                      | Promise\<void\>                | Остановка long polling: обрывает текущие запросы обновлений и ждёт обработки уже полученных                                                                                                                                                                                                                                                                                                               |
| connect                  | -                                                                                                                                                      | Promise\<boolean\>             | Подключение к БД и `ensureSchema()` без входящего запроса (cron, скрипты); после него `close()` закрывает БД                                                                                                                                                                                                                                                                                              |
| close                    | -                                                                                                                                                      | Promise\<void\>                | Остановка приёма запросов и polling, drain принятых операций и async responseCb, ожидание destroy плагинов и закрытие БД; повторный запуск требует нового Bot                                                                                                                                                                                                                                             |

**Регистрация обработчиков**

| Метод         | Параметры                                                                                                                                             | Возвращаемое значение  | Описание                                                                                                                                                                                                                                                                                      |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| addCommand    | commandName: string, slots: TSlots, cb: (userCommand: string, ctx: BotController) => void \| string \| Promise\<void \| string\>, isPattern?: boolean | Bot                    | Регистрация команды                                                                                                                                                                                                                                                                           |
| addAction     | actionName: string, cb: (userCommand: string, ctx: BotController) => void \| string \| Promise\<void \| string\>                                      | Bot                    | Обработчик нажатия кнопки с payload `name` (`'buy'`, `{"action":"buy"}`, `{"command":"buy"}`) и текста, равного имени. На подстроку не срабатывает                                                                                                                                            |
| defineAction  | actionName: string                                                                                                                                    | IButtonAction\<TData\> | Действие кнопки с данными: `addBtn(buttons, title, data)` создаёт кнопку, `handle((data, ctx) => ...)` получает разобранные данные. Ключи `action`/`command` в данных зарезервированы и игнорируются                                                                                          |
| defineMenu    | menuName: string, options: IMenuOptions                                                                                                               | IMenu                  | Меню из экранов: кнопки-переходы, «Назад», переход по нажатию и по названию кнопки; `menu.show(ctx, screen?)`                                                                                                                                                                                 |
| addEvent      | eventType: TEventType, cb: (ctx: BotController) => void \| false \| string \| Promise\<void \| false \| string\>                                      | Bot                    | Обработчик события платформы (фото, голосовое, callback, start и др.). Вызывается до шагов и команд; `false` — передать запрос обычному конвейеру                                                                                                                                             |
| removeEvent   | eventType: TEventType                                                                                                                                 | Bot                    | Удаление всех обработчиков события                                                                                                                                                                                                                                                            |
| clearEvents   | -                                                                                                                                                     | Bot                    | Удаление всех событийных обработчиков                                                                                                                                                                                                                                                         |
| removeCommand | commandName: string                                                                                                                                   | Bot                    | Удаление команды по имени                                                                                                                                                                                                                                                                     |
| clearCommands | -                                                                                                                                                     | Bot                    | Удаление всех команд                                                                                                                                                                                                                                                                          |
| addStep       | stepName: string, handler: IStepParam['cb']                                                                                                           | Bot                    | Регистрация шага (цепочки диалога)                                                                                                                                                                                                                                                            |
| removeStep    | stepName: string                                                                                                                                      | Bot                    | Удаление шага по имени                                                                                                                                                                                                                                                                        |
| clearSteps    | -                                                                                                                                                     | Bot                    | Удаление всех шагов и реестра форм (`startForm` после этого вернёт `false`)                                                                                                                                                                                                                   |
| addForm       | formName: string, options: IAddFormOptions                                                                                                            | Bot                    | Регистрация многошаговой формы: варианты-кнопки, пропуск, проверка и преобразование ответа, выход по чужой кнопке, возврат к предыдущему полю (опция `back`: точные триггеры `back.command` и текст кнопки `back.text`), предел попыток ввода (`maxAttempts`) с веткой отказа (`onExhausted`) |
| startForm     | ctx: BotController, formName: string, context?: TFormContext                                                                                          | boolean                | Запуск формы: первый вопрос с кнопками; `context` доступен в `prompt` и `onComplete`                                                                                                                                                                                                          |
| removeForm    | formName: string                                                                                                                                      | Bot                    | Удаление формы и её шагов (`__form_<имя>_<число>`; `user` не задевает `user_2`)                                                                                                                                                                                                               |

**Исходящие операции**

| Метод         | Параметры                                                                                                                                                                         | Возвращаемое значение          | Описание                                                                                                                                                                                                                    |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| send          | userId: string \| number, controllerOrText: BotController \| string \| ISendMessage, platform: TAppType                                                                           | Promise\<unknown \| boolean\>  | Отправка сообщения пользователю первым (Telegram, VK, MAX, Viber). `false` — не доставлено (ошибка API, сеть, таймаут) или платформа без рассылок; иначе результат адаптера (у встроенных чат-платформ — `'ok'`)            |
| broadcast     | userIds: readonly (string \| number)[], message: string \| ISendMessage \| ((userId) => BotController \| string \| ISendMessage), platform: TAppType, options?: IBroadcastOptions | Promise\<IBroadcastResult\>    | Рассылка многим получателям с лимитом платформы; `{ sent, failed }` и `onResult(userId, ok)` по каждому                                                                                                                     |
| sendTo        | destinationOrController: IMessageDestination \| BotController, controllerOrText: BotController \| string \| ISendMessage, options?: ISendToOptions                                | Promise\<IMessageRef \| null\> | Отправка по адресу (чат/группа/тред/личный диалог) с возвратом ссылки на сообщение; `null` — адаптер не подключён, отправка отклонена или адаптер не вернул идентификатор сообщения                                         |
| replyTo       | ref: IMessageRef, controllerOrText: BotController \| string \| ISendMessage                                                                                                       | Promise\<IMessageRef \| null\> | Ответ по ссылке на сообщение; цитирование — Telegram, VK, MAX; платформа без поддержки (Viber) отправляет без цитирования с предупреждением                                                                                 |
| editMessage   | ref: IMessageRef, controllerOrText: BotController \| string \| ISendMessage                                                                                                       | Promise\<IMessageRef \| null\> | Редактирование доставленного сообщения; возможности определяет адаптер. Неподдерживающий адаптер бросает `BotUnsupportedError`                                                                                              |
| deleteMessage | ref: IMessageRef                                                                                                                                                                  | Promise\<boolean\>             | Удаление доставленного сообщения. Неподдерживающий адаптер бросает `BotUnsupportedError`                                                                                                                                    |
| ephemeral     | destinationOrController: IMessageDestination \| BotController, controllerOrText: BotController \| string \| ISendMessage                                                          | Promise\<unknown \| boolean\>  | Скрытое (ephemeral) сообщение, видимое только получателю. Операция платформ с capability `sendEphemeral`; без неё бросает `BotUnsupportedError` — публичной замены нет                                                      |
| typing        | destinationOrController: IMessageDestination \| BotController                                                                                                                     | Promise\<boolean\>             | Показ «печатает» в чате (Telegram `sendChatAction`, VK `messages.setActivity`, MAX `/chats/{id}/actions`). `false` — платформа не умеет или отказала; контроллер вне обработки запроса (`appType === null`) бросает `Error` |
| streaming     | destinationOrController: IMessageDestination \| BotController, options?: IStreamingReplyOptions                                                                                   | StreamingReply                 | Обновляемый ответ: один пост + правки вместо потока сообщений, «печатает» до первого поста, отмена через AbortSignal/`stop()`, финализация `finish()`; длинный финал — несколько сообщений, отказ — `BotPlatformError`      |

`responseCb` в `webhookHandle` и `start` может быть асинхронным: фреймворк обрабатывает
отказ возвращённого промиса, а `close()` дожидается завершения отправки. Синхронные
возвращаемые значения колбэка не используются. При повторной доставке ответа колбэк вызывается
снова с сохранённым состоянием — результат должен быть детерминированным (без случайных значений
и счётчиков на уровне модуля).

### BotController

`BotController` — объект текущего запроса. Адаптер заполняет его данными платформы, `Bot`
передаёт ему управление, а ваш обработчик заполняет ответ. Экземпляр создаётся на каждый
запрос, поэтому данные между запросами хранят не в полях контроллера, а в `userData`: он
сохраняется после ответа.

Логику можно писать двумя способами: переопределить `action()` в наследнике или передать
callback в `addCommand`/`addEvent`/`addStep`. Callback получает контроллер вторым
аргументом; внутри наследника к тем же полям обращаются через `this`.

```ts
import { BotController } from 'umbot';

// Наследник нужен, когда логика общая для всех запросов: fallback, проверка прав,
// единая обработка события. Экземпляр создаётся на каждый запрос.
class CounterController extends BotController {
    action(): void {
        const previous = this.userData.count;
        // userData сохраняется фреймворком после обработки — счёт переживёт запрос
        const count = (typeof previous === 'number' ? previous : 0) + 1;
        this.userData.count = count;
        this.text = `Вы написали ${count}-й раз`;
        // reply-клавиатура «прилипает» к диалогу, поэтому её снимают явно
        this.buttons.remove();
    }
}
```

`action()` получает имя найденного шага, команды или интента; для события — его тип. Если
ничего не найдено, `intentName === null`; исключение — первый запрос сессии на голосовой
платформе (`messageId === 0`), для него подставляется `welcome`. `run()` вызывает `action()`
сам — переопределять его нельзя: в `run()` живёт поиск обработчиков, и вы потеряете его.
Подробно порядок разобран в [«Как устроен запрос»](#как-устроен-запрос).

#### Контроллер: адрес запроса `chatId`, `threadId`, `messageRef`

`chatId` — адрес ответа, `threadId` — тема внутри чата, `messageRef` — ссылка на сообщение
запроса. Первые два поля заполняет адаптер, `messageRef` — фреймворк; в личном диалоге `chatId`
совпадает с `userId` у Telegram, VK и MAX, а у Viber, Алисы, Маруси и SmartApp остаётся `null`.
Полные описания полей — в таблице свойств ниже.

Из пары «пользователь + чат» фреймворк строит **ключ разговорной сессии**: в личных чатах это
`userId`, в группах и тредах — `userId_chatId[_threadId]`. Если строковый id платформы содержит
«_», части ключа собираются в JSON-массив (включая личный диалог).
Без адаптера БД в JSON также кодируются идентификаторы пользователя с начальным `[` и темы личного чата.
При подключённой БД формат ключей прежний. Один человек в разных чатах получает
независимые шаги, формы и `userData`; настоящий `userId` при этом не меняется.
Очередь конкурентности (`turnConcurrency`) ключуется тем же ключом — подробности в
[Конфигурации](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/configuration).
`conversationKey` меняет **и** область состояния, **и** единицу сериализации очереди: не
используйте его как бизнес-ключ (номер заявки) — `userData` разных пользователей станет общим.
Для атомарности бизнес-операции нужна транзакция/compare-and-set приложения (см.
[рецепт 28](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/recipes#рецепт-28-заявка-с-ttl-и-конкурентным-подтверждением)).

#### Свойства

Свойства сгруппированы по назначению: что пришло в запросе, чем отвечают и где лежит
состояние. Адресация `chatId`/`threadId`/`messageRef` разобрана выше; там же — особенности
групп и тредов. Компоненты `buttons`, `card`, `sound` и `nlu` разобраны в разделе
[«Компоненты»](#компоненты).

**Запрос и адресация**

| Свойство            | Тип                                                      | Описание                                                                                                                                               |
| ------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| userId              | string \| number \| null                                 | Идентификатор пользователя (заполняет адаптер)                                                                                                         |
| chatId              | string \| number \| null                                 | Адрес чата ответа: Telegram `chat.id`, VK `peer_id`, MAX `chat_id`; в личном диалоге совпадает с `userId` (у Viber, Алисы, Маруси и SmartApp — `null`) |
| threadId            | string \| number \| null                                 | Тред внутри чата (Telegram forum topics); вне форумов — `null` (заполняет адаптер)                                                                     |
| messageRef          | IMessageRef \| null                                      | Ссылка на сообщение запроса; `null` вне сообщения (заполняет фреймворк)                                                                                |
| userToken           | string \| null                                           | Токен авторизации пользователя (если платформа его предоставляет)                                                                                      |
| userMeta            | unknown                                                  | Доп. информация о пользователе (зависит от платформы)                                                                                                  |
| messageId           | number \| string \| null                                 | Номер сообщения. `0` — начало новой сессии на голосовых платформах (по нему подставляется welcome)                                                     |
| userCommand         | string \| null                                           | Команда пользователя в нижнем регистре                                                                                                                 |
| originalUserCommand | string \| null                                           | Оригинальная команда пользователя                                                                                                                      |
| payload             | Record\<string, unknown\> \| string \| null \| undefined | Дополнительные параметры запроса (payload)                                                                                                             |
| eventType           | TEventType                                               | Универсальный тип события (`'message'`, `'photo'`, `'callback'`, `'start'`, …). Заполняется адаптером платформы; основа роутинга `bot.addEvent`        |
| nlu                 | Nlu                                                      | Данные NLU запроса (инициализируется лениво через getter)                                                                                              |
| match               | RegExpExecArray \| null                                  | Совпадение команды с регуляркой (лениво): группы в `match[1]`, `match.groups`. `null` для строковых команд                                             |
| userEvents          | IUserEvent \| null                                       | События пользователя (авторизация/оценка), если платформа присылает                                                                                    |
| isScreen            | boolean                                                  | Есть ли экран у пользователя (если платформа сообщает)                                                                                                 |
| requestObject       | unknown                                                  | Оригинальный объект запроса от платформы; только для чтения (проверьте форму и приведите к своему интерфейсу)                                          |

**Ответ пользователю**

| Свойство      | Тип                                 | Описание                                                                                                                                                                            |
| ------------- | ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| text          | string                              | Текст ответа пользователю                                                                                                                                                           |
| tts           | string \| null                      | Текст для озвучки (на голосовых платформах, если `null` — может быть автоматически подставлен из `text`)                                                                            |
| buttons       | Buttons                             | Компонент кнопок (инициализируется лениво через getter)                                                                                                                             |
| card          | Card                                | Компонент карточек/галерей (инициализируется лениво через getter)                                                                                                                   |
| sound         | Sound                               | Звуковые эффекты (инициализируется лениво через getter)                                                                                                                             |
| api           | IControllerApi \| null              | API-фасад активной платформы: `sendPhoto/sendDocument/sendAudio/sendVideo/answerCallback/can` и опциональный `sendOutgoingDocument`. Ленивый объект; `null` на голосовых платформах |
| isEnd         | boolean                             | Завершить сессию. Читают голосовые платформы; чат-платформы флаг игнорируют                                                                                                         |
| isAuth        | boolean                             | Запросить авторизацию пользователя (account linking; Алиса)                                                                                                                         |
| isSendRating  | boolean                             | Запросить оценку навыка (специальный ответ уходит только на SmartApp)                                                                                                               |
| emotion       | string \| null                      | Эмоция ответа ассистента (SmartApp: `'radost'`, `'pechal'`, …)                                                                                                                      |
| appeal        | 'official' \| 'no_official' \| null | Стиль обращения (SmartApp; приходит в запросе)                                                                                                                                      |
| skipAutoReply | boolean                             | Если `true`, фреймворк не будет пытаться “авто-отправить” ответ (актуально для платформ, где вы сами отправляете сообщения через API)                                               |

**Состояние и служебные данные**

| Свойство        | Тип                    | Описание                                                                                                                                                                       |
| --------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| userData        | TUserData              | Данные пользователя (БД или локальное хранилище, в зависимости от `setAppConfig`)                                                                                              |
| state           | TPlatformState \| null | Состояние платформы: Алиса и Маруся заполняют его из запроса независимо от `isLocalStorage`; SmartApp хранит данные во внешнем хранилище; на чат-платформах обычно `null`      |
| thisIntentName  | string \| null         | Имя шага/интента, которое нужно сохранить как “следующий шаг”                                                                                                                  |
| oldIntentName   | string \| null         | Имя предыдущего шага/интента (из `userData.oldIntentName` или из `state.oldIntentName`)                                                                                        |
| appContext      | AppContext             | Контекст приложения (конфиг, реестры, логгер)                                                                                                                                  |
| appType         | TAppType \| null       | Платформа, от которой получен запрос (заполняется фреймворком при обработке)                                                                                                   |
| platformOptions | IPlatformOptions       | Служебные данные запроса от адаптера, ядра и middleware: `clientIp`, `requestId`, `rateLimitOverflow`, `handlerError` и др. Читайте; пишите только в своём адаптере/middleware |

#### Методы

| Метод          | Параметры                                                         | Возвращаемое значение   | Описание                                                                                                                         |
| -------------- | ----------------------------------------------------------------- | ----------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| action         | intentName: string \| null, isCommand?: boolean, isStep?: boolean | void \| Promise\<void\> | Ваш основной обработчик. Вызывается фреймворком (переопределяется в наследнике); может быть `async` — фреймворк дождётся промиса |
| run            | -                                                                 | void \| Promise<void>   | Запуск обработки запроса (вызывается фреймворком; вручную обычно не вызывают)                                                    |
| setAppContext  | appContext: AppContext                                            | this                    | Установка контекста приложения (обновляет контекст в уже созданных компонентах `buttons` и `card`)                               |
| clearStoreData | -                                                                 | void                    | Полный сброс состояния контроллера: текст, tts, пользовательские данные, флаги и кэш NLU                                         |
| isButtonsInit  | -                                                                 | boolean                 | `true`, если компонент кнопок был инициализирован (через getter `buttons`)                                                       |
| isCardInit     | -                                                                 | boolean                 | `true`, если компонент карточек был инициализирован (через getter `card`)                                                        |
| isSoundInit    | -                                                                 | boolean                 | `true`, если компонент звуков был инициализирован (через getter `sound`)                                                         |
| isNluInit      | -                                                                 | boolean                 | `true`, если компонент NLU был инициализирован (через getter `nlu`)                                                              |
| setThisUser    | thisUser: INluThisUser                                            | this                    | Подставляет данные текущего пользователя в NLU (`getUserName` и проверки интентов)                                               |

`clearStoreData()` фреймворк вызывает сам, когда переиспользует контроллер (например, в
`BotTest`). В прикладном коде вызывать его вручную нужно, только если вы сами держите
экземпляр.

## Обработка запроса

Прежде чем выбрать обработчик, запрос проходит middleware — она может остановить обработку.
Затем `run()` выбирает ровно один обработчик — в фиксированном порядке, который важно знать,
чтобы обработчики не перекрывали друг друга:

1. **Событие** (`addEvent`) — проверяется первым и только для своего типа (`photo`,
   `callback`, `start` и т.п.).
2. **Шаг** (`addStep`) — активный шаг диалога, сохранённый в `thisIntentName`/`oldIntentName`.
3. **Команда** (`addCommand`, `addAction`) — слоты и payload-действия.
4. **Интент** из `setPlatformParams`. По умолчанию в списке есть `welcome` и `help`, поэтому
   реплика, совпавшая с их слотами, обрабатывается здесь — до fallback.
5. **Fallback** — команда `'*'`, если она зарегистрирована. Она завершает поиск: принудительный
   `welcome` дальше не подставляется.
6. **Принудительный `welcome`** — только когда интент не найден, fallback не зарегистрирован,
   а `messageId === 0`.
7. **`action()`** — после выбранного обработчика, если тот не вернул `false`. При пустом тексте
   `BaseBotController` подставляет `empty_text`; при наследовании напрямую от `BotController`
   задайте текст сами.

Событие может отказаться (`return false`) и передать запрос дальше; шаг — тоже. Команда и
интент выполняются до конца: если совпали, остальные не проверяются.

### Middleware

Middleware — функция, которая получает контроллер и следующий шаг цепочки. Она нужна для
сквозных задач, не относящихся к конкретной команде: проверка доступа, лимит запросов,
логирование, подстановка общих данных. Глобальный middleware (`bot.use(fn)`) выполняется
для всех платформ; `bot.use(platform, fn)` ограничивает его одной.

```ts
// Функция для обработки следующего шага в цепочке middleware
type MiddlewareNext = () => Promise<void>;

// Функция промежуточной обработки
type MiddlewareFn = (ctx: BotController, next: MiddlewareNext) => void | Promise<void>;
```

```ts
// Глобальный middleware: выполняется до выбора команды на каждом запросе.
// bot.use('telegram', fn) ограничивает его одной платформой.
bot.use(async (ctx, next) => {
    const started = performance.now();
    // Без next команда не выполнится: обработчик не запустится, а ответ
    // останется пустым, если middleware сам не заполнил ctx
    await next();
    ctx.appContext.logMetric('request_ms', performance.now() - started, {
        platform: String(ctx.appType),
    });
});
```

Исключение внутри middleware логируется. Если оно возникло до `next()`, обработчик не
запускается и ответ уходит пустым для платформы; после `next()` обработчик уже выполнен, и
исключение его не отменяет. Поэтому проверки, которые должны «пропустить или остановить»,
лучше писать без исключений — вернуть управление, не вызывая `next()`.

<a id="событийный-роутинг-addevent"></a>

### Событийный роутинг (`addEvent`)

Текстовые команды не покрывают фото, голосовые, нажатия кнопок и служебные запросы. Разбирать
`requestObject` вручную пришлось бы в каждом обработчике и по-разному для каждой платформы.
`addEvent` — аналог `bot.on(':photo')` в Telegram-фреймворках, но сразу для всех подключённых
платформ: адаптер сам определяет тип события и записывает его в `ctx.eventType`, а обработчики
вызываются **до** шагов и команд.

```ts
import type { TEventType } from 'umbot';

// Стандартный переносимый перечень (TStandardEventType). Полный TEventType открыт
// для расширения: пакет адаптера добавляет свои события декларацией
// `declare module 'umbot'` (реестр IEventTypeRegistry) — без правки ядра.
// Разбор и примеры — в разделе «Расширяемые события» руководства по адаптеру.
type TStandardEventType =
    | 'message' // текстовое сообщение (значение по умолчанию)
    | 'photo'
    | 'voice'
    | 'video'
    | 'document'
    | 'location'
    | 'contact'
    | 'sticker'
    | 'callback' // нажатие inline/callback-кнопки
    | 'inline' // inline-запрос (пока только Telegram)
    | 'message_edited'
    | 'channel_post'
    | 'start' // начало диалога (deep-link payload в ctx.payload)
    | 'subscribed'
    | 'unsubscribed'
    | 'auth' // завершение привязки аккаунта (Алиса account_linking)
    | 'rating'; // результат оценки (SmartApp)

// Валидаторы событийного слоя (экспорт из 'umbot'):
declare const ALL_EVENT_TYPES: readonly TStandardEventType[];
declare function isEventType(event: string): event is TStandardEventType;
```

Поддержка объявляется самим адаптером (поле `supportedEvents`): Telegram — медиа/callback/inline/edited/каналы/start;
VK — message/callback/start; MAX — message/callback/start/edited; Viber — медиа-типы/start/subscribed/unsubscribed;
Алиса — message/auth; SmartApp — message/start/rating; Маруся — message/auth. Обработчик вызывается,
когда адаптер передаёт событие этого типа. Кастомная платформа (`BasePlatform`) объявляет
собственный `supportedEvents` и автоматически участвует в валидации: `bot.addEvent` предупреждает, если событие не
поддерживает ни один подключённый адаптер (обработчик при этом регистрируется и заработает после подключения нужной
платформы). Событие, объявленное пакетом адаптера через реестр `IEventTypeRegistry`, типизируется в `bot.addEvent` и
`ctx.eventType` наравне со стандартными.

Служебные события `message_edited` MAX и `unsubscribed` Viber вызывают только
обработчики `addEvent`. Если обработчиков нет, событие сразу подтверждается.
Свой адаптер включает это тем же флагом `ctx.platformOptions.eventHandlersOnly = true`
в `setQueryData` — команды и fallback не запускаются; разбор — в «Адаптере платформ».

Сводная таблица `supportedEvents` по адаптерам (значения — из `supportedEvents` в коде адаптеров):

| Платформа | `supportedEvents`                                                                                                                                   |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Telegram  | `message`, `photo`, `voice`, `video`, `document`, `location`, `contact`, `sticker`, `callback`, `inline`, `message_edited`, `channel_post`, `start` |
| VK        | `message`, `callback`, `start`                                                                                                                      |
| MAX       | `message`, `callback`, `start`, `message_edited`                                                                                                    |
| Viber     | `message`, `photo`, `video`, `document`, `contact`, `location`, `sticker`, `start`, `subscribed`, `unsubscribed`                                    |
| Алиса     | `message`, `auth`                                                                                                                                   |
| Маруся    | `message`, `auth`                                                                                                                                   |
| SmartApp  | `message`, `start`, `rating`                                                                                                                        |

```ts
import { BotController } from 'umbot';

// Фото от пользователя — без ручного разбора requestObject
bot.addEvent('photo', (ctx) => {
    ctx.text = 'Отличное фото!';
});

// Нажатие кнопки (payload в ctx.payload)
bot.addEvent('callback', (ctx) => {
    ctx.text = `Вы нажали: ${String(ctx.payload)}`;
});

// «Фильтр»: перехватываем только спам, остальные сообщения отдаём обычному
// конвейеру — обработчик вернул false, команды продолжают поиск
bot.addEvent('message', (ctx) => {
    if (!ctx.userCommand?.includes('спам')) return false;
    ctx.text = 'Так писать нельзя.';
});

// События можно обрабатывать и в action() по ctx.eventType
class MyController extends BotController {
    action(): void {
        if (this.eventType === 'photo') this.text = 'Фото!';
    }
}
```

Семантика обработчика:

- вернул что угодно, кроме `false` (включая `void`) — событие перехвачено: строка, если возвращена, станет текстом
  ответа; обработка завершена, команды не ищутся;
- вернул `false` — «событие не моё», конвейер продолжится (шаги → команды → интенты → fallback); только так можно
  передать запрос обычному конвейеру;
- `async`-обработчики поддерживаются, фреймворк дожидается результата;
- исключение обработчика не роняет запрос: пользователь получает текст «Не удалось
  обработать запрос. Попробуйте ещё раз.», остальные обработчики события не вызываются;
- несколько обработчиков одного события идут по порядку регистрации до первого не-`false`.

<a id="ссылка-приглашение-событие-start"></a>

#### Ссылка-приглашение (событие `start`)

Открытие приложения по ссылке с параметром (код комнаты, реферальная метка) приходит событием `start`, параметр — в
`ctx.payload` строкой с исходным регистром:

| Платформа | Ссылка                                        | Когда приходит `start`                                                                          |
| --------- | --------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Telegram  | `t.me/<бот>?start=<параметр>`                 | сообщение `/start <параметр>` (`userCommand` в нижнем регистре; исходный регистр — в `payload`) |
| VK        | `vk.me/<сообщество>?ref=<параметр>`           | первое сообщение после перехода по ссылке (поле `ref`; `ref_source` — в `requestObject`)        |
| MAX       | `max.ru/<бот>?start=<параметр>`               | нажатие «Начать» (`bot_started`); без параметра в ссылке `payload` — `null`                     |
| Viber     | `viber://pa?chatURI=<бот>&context=<параметр>` | открытие диалога (`conversation_started`); без параметра `payload` — `null`                     |

`/start` без параметра в Telegram и сообщение без `ref` в VK остаются обычными сообщениями (`message`). Если обработчик
`start` вернул `false`, запрос идёт дальше по конвейеру: в Telegram срабатывают команды по тексту `/start`.

```ts
bot.addEvent('start', (ctx) => {
    // «Начать» без параметра: не наш случай, пусть работают команды
    if (typeof ctx.payload !== 'string' || !ctx.payload) return false;
    ctx.text = `Вы вошли в комнату ${ctx.payload}`;
});
```

### Команды и шаги

Команда — самый частый способ описать обработчик: список слотов (слов или регулярных
выражений) и callback. Шаг — продолжение диалога: когда пользователь ответил на вопрос,
следующий запрос должен попасть в шаг, а не искать команду по тексту. Состояние шага
хранится в контроллере — `thisIntentName` (он сохраняется в `userData`); команда состояния
не имеет.

Непустая строка из обычного или асинхронного обработчика `addCommand()` становится текстом
ответа. Пустая строка и нестроковые значения оставляют текст, заданный через контроллер.

При `isPattern: true` строка и объединение нескольких слотов используют флаги `ium`.
Одиночный `RegExp` сохраняет свои флаги и при включении группировки команд.
Поиск каждого запроса начинается с начала текста независимо от `lastIndex`.

Строковые слоты без `isPattern` сравниваются с `userCommand` как есть, поэтому пишите их в нижнем регистре: адаптеры
приводят текст запроса к нижнему регистру. Сначала проверяется точное совпадение строкового
слота, затем подстроки и регулярные выражения; среди кандидатов одного этапа побеждает
зарегистрированная раньше — порядок регистрации задаёт приоритет. Команда с пустым массивом
слотов не регистрируется: в `warn.log` появится предупреждение. Исключение — `welcome` и
`help`, для которых подставляются дефолтные слоты.

```ts
// Команда начинает цепочку: после ответа пользователя запрос попадёт в шаг
bot.addCommand('order', ['заказ'], (_, ctx) => {
    ctx.text = 'Как вас зовут?';
    // Шаг сохраняется в userData и сработает на следующем запросе
    ctx.thisIntentName = 'order_name';
});

bot.addStep('order_name', (ctx) => {
    // В шаге весь текст доступен в userCommand: команду не ищем
    ctx.userData.name = ctx.userCommand;
    ctx.text = `Спасибо, ${String(ctx.userData.name)}. Куда доставить?`;
    ctx.thisIntentName = 'order_address';
});

bot.addStep('order_address', (ctx) => {
    ctx.userData.address = ctx.userCommand;
    // Пустая строка/null завершает цепочку: следующий запрос ищет команду
    ctx.thisIntentName = null;
    ctx.text = 'Заказ принят.';
});
```

Шаг может вернуть `false` — тогда он считается неприменимым, и поиск продолжается
командами. Так делают шаги меню: название кнопки проверяется только внутри экрана, а
остальной текст уходит обычному конвейеру.

```ts
// Параметры зарегистрированной команды
interface ICommandParam<TBotController extends BotController = BotController> {
    slots?: TSlots; // Триггеры активации (строки или RegExp)
    isPattern?: boolean; // Интерпретировать slots как RegExp
    cb: (
        userCommand: string,
        botController: TBotController,
    ) => void | string | Promise<void | string>;
    regExp?: RegExp; // Скомпилированное RegExp (заполняется автоматически)
    isRegExpString: boolean; // Флаг строкового RegExp
}

// Параметры шага (цепочки диалога)
interface IStepParam<TBotController extends BotController = BotController> {
    stepName: string; // Уникальное имя шага
    // false — шаг не применим, поиск продолжится командами; строка — текст ответа
    cb: (botController: TBotController) => void | false | string | Promise<void | false | string>;
}

// Тип слотов команды
type TSlots = (string | RegExp)[];

// Кастомный резолвер команд
type TCommandResolver = (
    userCommand: string,
    commands: Map<string, ICommandParam>,
) => string | null | Promise<string | null>;
```

<a id="аргументы-команды-definecommand"></a>

#### Аргументы команды (`defineCommand`)

Разбирать `userCommand` вручную (обрезать команду, делить на токены, проверять числа)
приходится почти в каждой команде с параметрами, и ошибки в этом разборе однотипны.
`defineCommand` описывает схему один раз: она даёт разбор ввода (`parse()`), проверку типов
и автосправку (`help()`). Поиск команд схема не меняет — регистрация остаётся в
`bot.addCommand`, разбор идёт внутри обработчика.

```ts
import { defineCommand } from 'umbot';

const weather = defineCommand({
    name: 'weather',
    slots: ['погода'],
    description: 'Прогноз погоды',
    args: [
        { kind: 'string', name: 'city', required: true, description: 'Город' },
        { kind: 'number', name: 'days', defaultValue: 3, description: 'Дней' },
        { kind: 'flag', name: 'hourly', description: 'Почасовой прогноз' },
    ],
});

bot.addCommand('weather', [...weather.slots], (_, ctx) => {
    const parsed = weather.parse(ctx.userCommand ?? '');
    if (!parsed.ok) {
        // Понятная ошибка уже содержит строку использования: не нужно писать свою
        ctx.text = parsed.error;
        return;
    }
    ctx.text = `Город ${parsed.args.city} на ${String(parsed.args.days)} дн.`;
});

// Схема не регистрирует команду: help() можно показать и отдельной командой
bot.addCommand('weather-help', ['помощь погода'], (_, ctx) => {
    ctx.text = weather.help();
});
```

- `parse(text)` — триггер отрезается как подстрока (как его ищет реестр), остальное
  токенизируется с поддержкой кавычек (`погода "новая зеландия" 3`); флаги `--имя`
  могут стоять в любом месте. Результат — union по `ok`: успех даёт `args`
  (обязательные значения, подставленные `defaultValue`, флаги `true`/`false`),
  отказ — код (`missing_required` / `bad_number` / `unknown_token`) и человекочитаемое
  объяснение со строкой использования.
- `help()` — многострочная справка: строка использования (`<обязательный>`,
  `[необязательный]`) и по строке на аргумент.

### Группы регулярных выражений (`match`)

Если слот — регулярное выражение, обработчику часто нужны не только факт совпадения, но и
захваченные группы: номер заказа, слово-параметр. Прогонять регулярку второй раз вручную
бессмысленно и опасно: результат может отличаться от того, что выбрал реестр. Поэтому
фреймворк запоминает сработавшую регулярку и отдаёт совпадение в `ctx.match`.

```ts
// Группа (\d+) попадает в ctx.match[1]: второй прогон регулярки не нужен
bot.addCommand('order', [/(?:заказ|купить)\s+(\d+)/], (_, ctx) => {
    ctx.text = `Оформляю заказ №${ctx.match?.[1]}`;
});
```

`match` вычисляется лениво: фреймворк запоминает регулярку сработавшей команды, а сам
прогон делает только при первом чтении — запросы, не использующие группы, не тратят время.
Для строковых команд `match === null`.

<a id="действия-кнопок-addaction"></a>

### Действия кнопок (`addAction`)

Нажатие inline-кнопки приходит текстом payload, а не командой пользователя. `addAction` —
аналог `bot.action()` в Telegram-фреймворках — связывает payload с обработчиком: он
срабатывает на нажатие и на текст, **равный** имени действия (голосовые платформы), но не на
подстроку — сообщение «хочу buyer» действие `buy` не вызовет. Поэтому имена действий не нужно
делать уникальными префиксами. Формат самих кнопок и лимиты рядов — в разделе
[«Компоненты»](#компоненты).

```ts
bot.addCommand('catalog', ['каталог'], (_, ctx) => {
    ctx.text = 'Выберите товар:';
    // payload 'buy' уходит в кнопку; платформа вернёт его при нажатии
    ctx.buttons.addBtn('iPhone', null, 'buy').addBtn('MacBook', null, 'buy');
});

// Сработает при нажатии кнопки с payload 'buy'
// (или payload {"command":"buy"}): сообщение-кнопка идёт как команда 'buy'
bot.addAction('buy', (_, ctx) => {
    ctx.text = 'Оформляем заказ...';
});
```

Адаптеры Telegram, VK, MAX и Алисы нормализуют payload `'buy'`, `{"action":"buy"}` или
`{"command":"buy"}` в имя действия. Если одно и то же имя зарегистрировано и командой, и
действием, используется последняя регистрация: `addAction` вызывает тот же реестр и
перезаписывает callback и слоты прежней команды (с предупреждением в лог).

#### Кнопки с данными — метод `Bot.defineAction()`

Когда кнопка несёт данные (id комнаты, вариант, страницу), описывать действие вручную
неудобно: нужно собрать payload, разобрать его и не забыть зарезервированные ключи.
`defineAction` делает это один раз — как `CallbackData` в aiogram: описание создаёт кнопки
и регистрирует обработчик, который получает данные уже разобранными (payload без поля
`action`). `defineAction` — метод инстанса `Bot` (`bot.defineAction(...)`), а не отдельный
импорт из `umbot` или `umbot/core`.

```ts
import type { Bot } from 'umbot';

interface IMember {
    id: string;
    name: string;
}

declare function loadMembers(): Promise<IMember[]>;

function registerKick(bot: Bot): void {
    // Описание действия: тип данных задаёт форму payload
    const kick = bot.defineAction<{ p: string }>('kick');

    kick.handle((data, ctx) => {
        // В data только p: поле action фреймворк уже отрезал
        ctx.text = `Участник ${data.p} исключён`;
    });

    bot.addCommand('members', ['участники'], async (_, ctx) => {
        const members = await loadMembers();
        ctx.text = 'Участники комнаты:';
        for (const member of members) {
            // payload { action: 'kick', p: member.id } собирается автоматически
            kick.addBtn(ctx.buttons, `Исключить ${member.name}`, { p: member.id });
        }
    });
}
```

Данные хранятся в самой кнопке: Telegram принимает payload до 64 байт, VK — до 255 символов
(адаптер считает кодовые точки, не байты). Если payload длиннее 64 байт и подключён Telegram,
`addBtn` пишет предупреждение в лог — сократите данные (короткие ключи, id вместо названий). Ключи `action` и `command` в данных
зарезервированы для маршрутизации нажатия и игнорируются (с предупреждением): кнопка всегда
ведёт на своё действие.

<a id="меню-из-экранов-definemenu"></a>

#### Меню из экранов (`defineMenu`)

Меню «Главная → Раздел → Назад» легко превращается в набор шагов и условий, которые
дублируются в каждом приложении. `defineMenu` описывает экраны таблицей: `menu.show(ctx,
экран)` выводит текст экрана, его кнопки и «Назад» (если у экрана есть `parent`).

```ts
interface IMenuOptions<TBotController extends BotController = BotController> {
    screens: Record<string, IMenuScreen<TBotController>>; // экраны по именам
    start?: string; // экран по умолчанию; без поля — первый в screens
    backText?: string; // текст кнопки возврата (по умолчанию 'Назад')
}

interface IMenuScreen<TBotController extends BotController = BotController> {
    text: string | ((ctx: TBotController) => string);
    buttons?: IMenuButton[]; // в порядке показа
    parent?: string; // куда ведёт «Назад»; без поля кнопки нет
    onShow?: (ctx: TBotController) => void | Promise<void>; // после текста и кнопок: карточки, Navigation, форма
}

interface IMenuButton {
    title: string;
    to?: string; // переход на экран
    url?: string; // кнопка-ссылка
    payload?: TButtonPayload; // другое действие, например buy.payload({ id: 7 })
}

interface IMenu<TBotController extends BotController = BotController> {
    readonly name: string;

    show(ctx: TBotController, screen?: string): void | Promise<void>; // без screen или для неизвестного — start
    payload(screen: string): Record<string, unknown>; // кнопка перехода вне меню
}
```

```ts
const menu = bot.defineMenu('main', {
    screens: {
        home: {
            text: 'Чем помочь?',
            buttons: [
                { title: 'Тарифы', to: 'prices' },
                { title: 'Сайт', url: 'https://example.com' },
            ],
        },
        // parent добавляет кнопку «Назад» на экран prices
        prices: { text: 'Базовый — 0 ₽, Премиум — 299 ₽', parent: 'home' },
    },
});

// show сам выставит текст, кнопки и шаг экрана
bot.addCommand('menu', ['меню', '/start'], (_, ctx) => menu.show(ctx));
```

Как работает переход:

- **Нажатие кнопки** — экран записан в payload кнопки (`{ action: '__menu_<имя>', s: экран }`), поэтому нажатие
  срабатывает на любой платформе и в любой момент, даже если пользователь между нажатиями писал другое.
- **Название кнопки текстом или голосом** — `show` ставит `thisIntentName` на шаг экрана (`__menu_<имя>_<экран>`), и
  следующая реплика сначала сравнивается с кнопками этого экрана (без учёта регистра). Не совпала — шаг возвращает
  `false`, и запрос уходит обычным командам. Кнопки `url` и `payload` по названию не срабатывают.
- `onShow` вызывается после того, как задан шаг экрана, поэтому может перевести диалог дальше (`bot.startForm(...)`,
  свой `thisIntentName`). Если `onShow` асинхронный, верните результат `show` из обработчика — фреймворк его дождётся.

`userData` меню не использует: текущий экран хранится в `oldIntentName`, как у обычных шагов. При регистрации
`defineMenu` предупреждает о переходах на несуществующие экраны и, при подключённом Telegram, о payload
длиннее 64 байт (его лимит) — держите имена меню и экранов короткими. Внутренние имена `__menu_<имя>` (действие) и
`__menu_<имя>_<экран>` (шаги) не используйте для своих команд и шагов.

<a id="api-платформы-ctxapi"></a>

### API платформы (`ctx.api`)

Иногда нужно не просто ответить текстом, а отправить фото, документ или подтвердить нажатие
кнопки — операцией, которой нет в общем ответе. Для этого служит фасад `ctx.api`: он
скрывает различия платформ. На голосовых платформах фасад равен `null`, а неподдерживаемый
метод возвращает `null` и пишет предупреждение в лог.

```ts
// photo-обработчик: отправляем фото в ответ
bot.addEvent('photo', async (ctx) => {
    // Метод фасада сам выбирает API платформы; без поддержки — null и warning в логе
    await ctx.api?.sendPhoto('answer.jpg', { caption: 'Вот ваш отчёт' });
    ctx.skipAutoReply = true; // ответ уже отправлен вручную
});

// Подтверждение нажатия кнопки на любой callback-платформе
bot.addAction('buy', async (_, ctx) => {
    // Без подтверждения платформа показывает «часики» у кнопки
    await ctx.api?.answerCallback('Заказ оформлен!');
});
```

Методы фасада:

| Метод          | Описание                                                   | Telegram | VK         | MAX | Viber |
| -------------- | ---------------------------------------------------------- | -------- | ---------- | --- | ----- |
| sendPhoto      | Отправка фото (локальный путь, URL или file_id/attachment) | ✓        | ✓ (upload) | ✓   | —     |
| sendDocument   | Отправка файла/документа по локальному пути или URL        | ✓        | ✓ (upload) | ✓   | —     |
| sendAudio      | Отправка аудио                                             | ✓        | —          | ✓   | —     |
| sendVideo      | Отправка видео                                             | ✓        | —          | ✓   | —     |
| answerCallback | Ответ на нажатие callback-кнопки                           | ✓        | ✓          | ✓   | —     |
| can(method)    | Проверка поддержки метода текущей платформой               | ✓        | ✓          | ✓   | —     |

Фасад — ленивый объект: создаётся при первом обращении к `ctx.api`, на голосовых платформах
(Алиса, SmartApp, Маруся) равен `null` (их ответ формируется телом webhook — используйте
`card`/`sound`). Неподдерживаемые методы логируют предупреждение и возвращают `null`;
поддержка проверяется заранее через `can()`. У Viber `can()` возвращает `false` для всех
методов: Bot API принимает медиа только по публичному URL с размером. Фасад при этом
существует (`createApi()`), но вызовы возвращают `null`; используйте `controller.card` или
`ViberRequest` напрямую.

Входящие файлы доступны через `getAttachments(ctx)` из `umbot/plugins`. Сторонние адаптеры
подключают их опциональным методом `IPlatformAdapter.getAttachments(controller)` и собирают
дескрипторы хелпером `makeAttachment` (экспортируется из `umbot/plugins`; `asString`/`asNumber`
приводят поля payload).
См. [контракт входящих вложений](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/platformAdapter#входящие-вложения).

Исходящие документы отправляет `sendDocument(ctx, file)` из `umbot/plugins` (метод фасада —
`ctx.api.sendOutgoingDocument?`):

```ts
import type { BotController } from 'umbot';
import { sendDocument, type TOutgoingDocument } from 'umbot/plugins';

function sendReport(ctx: BotController, report: TOutgoingDocument): Promise<boolean> {
    // true — документ доставлен; false — отказ API, причина в логе
    return sendDocument(ctx, report);
}
```

`TOutgoingDocument` — один из источников `{ path }`, `{ url, size, allowPrivateHosts? }`
(обязателен фактический размер) или `{ buffer, filename }`, плюс необязательные `caption`
и `cache: false`. Telegram, VK и MAX загружают файл и кэшируют выданный токен в таблице
`DocumentTokens`, поэтому повторная отправка того же файла не грузит его заново (нужен
DB-адаптер; без него отправка работает, кэша нет). Строка кэша живёт 30 суток и удаляется
TTL-политикой адаптера; затем файл загружается заново. При явном отказе платформы по
кэшированному токену файл загружается заново и отправляется повторно: Telegram — по
подтверждённой ошибке `file_id`, VK — по ошибке 100/104 с конкретным указанием неверного
или отсутствующего вложения, MAX — по `attachment.not.found`. При прочих отказах, включая
неизвестную ошибку запроса, сетевой сбой, тайм-аут, внутреннюю ошибку API, лимит и
`attachment.not.ready`, вызов возвращает `false` с сохранением кэша. Viber принимает только публичный URL
с размером — `path`/`buffer` дают `BotUnsupportedError`; голосовые платформы и фасады без
этого метода — тоже `BotUnsupportedError`, а не молчаливый пропуск. Предел файла — 50 МБ.
`url` скачивается на стороне приложения: передавайте только доверенные адреса.

Память зависит от источника: `path` читается лениво (`openAsBlob`) и целиком в память не
загружается; `url` скачивается целиком с проверкой `size` и буферизуется — при параллельных
загрузках память складывается; `buffer` уже находится в памяти вызывающего. Для больших и
частых файлов предпочтителен `path`.

Фасад выбирается адаптером: метод `createApi(controller)` контракта `IPlatformAdapter`
(базовая реализация `BasePlatform` возвращает `null`). Кастомная платформа подключает свой
фасад переопределением этого метода — возвращает объект, реализующий `IControllerApi`;
пример — в
[platform-integration.md](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/platform-integration),
раздел «API платформы».

<a id="формы-addform"></a>

### Формы (`addForm`)

Многошаговая форма — обёртка над шагами: каждое поле становится отдельным шагом, ответы
собираются в объект и передаются в `onComplete`. Без формы пришлось бы вручную заводить
шаги, помнить текущее поле и проверять ответы; форма делает это по описанию полей и
позволяет задать проверку, варианты-кнопки, пропуск и ветку отказа. Запускайте форму через
`bot.startForm(ctx, name, context?)`: он задаёт первый вопрос с кнопками и передаёт
контекст (например, id комнаты) в `prompt` и `onComplete`.

```ts
import type { BotController, TFormContext, TFormValidatorName, TParseCb, TValidateCb } from 'umbot';

// Одно поле формы
interface IAddFormField<TBotController extends BotController = BotController> {
    name: string; // Ключ поля в объекте ответов
    prompt: string | ((ctx: TBotController, context: TFormContext) => string); // Вопрос пользователю
    options?: string[]; // Варианты — кнопками; ответ должен совпасть с одним из них (без учёта регистра)
    optional?: boolean; // Кнопка «Пропустить»; пропущенного поля нет в ответах
    // Имя встроенного правила ('email', 'number', …) или функция:
    // true — принято; false — повторить prompt; string — текст ошибки пользователю
    validate?: TFormValidatorName | TValidateCb;
    // Имя встроенного правила или функция преобразования:
    // { value } — в ответы попадёт value; { error } — вопрос повторяется
    parse?: TFormValidatorName | TParseCb<TBotController>;
    // Условный переход: имя следующего поля или функция от ответа.
    // null / '' — обычный переход к следующему по порядку (см. «Условные переходы»)
    next?: string | null | ((answer: unknown, ctx: TBotController) => string | null);
    // Предел неверных попыток этого поля; перекрывает maxAttempts формы
    maxAttempts?: number;
    // Ветка отказа при исчерпании попыток поля (см. «Предел попыток ввода»)
    onExhausted?: (
        ctx: TBotController,
        answers: Record<string, unknown>,
        context: TFormContext,
    ) => void | Promise<void>;
}

// Параметры addForm
interface IAddFormOptions<
    TBotController extends BotController = BotController,
    TAnswers extends Record<string, unknown> = Record<string, string>,
> {
    fields: IAddFormField<TBotController>[]; // Поля, обрабатываются последовательно
    // Вызывается после заполнения всех полей; context — из startForm ({} без него)
    onComplete: (
        ctx: TBotController,
        answers: TAnswers,
        context: TFormContext,
    ) => void | Promise<void>;
    cancelText?: string; // Текст при отмене (по умолчанию 'Форма отменена.')
    cancelCommands?: string[]; // Команды отмены (по умолчанию ['отмена', 'cancel'])
    skipText?: string; // Кнопка пропуска (по умолчанию 'Пропустить')
    invalidOptionText?: string; // Ответ не из options (по умолчанию 'Выберите один из вариантов.')
    // Callback-кнопка или текст, равный команде (не вариант ответа), — выход из формы,
    // запрос уходит обычному конвейеру. Без опции такой ввод — ответ на вопрос
    escape?: boolean;
    // Предел неверных попыток для всех полей (по умолчанию не ограничено)
    maxAttempts?: number;
    // Ветка отказа по умолчанию для полей без своего onExhausted
    onExhausted?: (
        ctx: TBotController,
        answers: Record<string, unknown>,
        context: TFormContext,
    ) => void | Promise<void>;
    // Текст отказа, когда onExhausted не задан
    onExhaustedText?: string; // (по умолчанию 'Превышен лимит попыток ввода. Форма завершена.')
    // Возврат к предыдущему полю (см. «Возврат к предыдущему полю»)
    back?: { command: string | string[]; text?: string };
}
```

Порядок проверки ответа: команда отмены → триггер `back` → выход по `escape` → пропуск →
`options` → `validate` → `parse`.

#### Готовые правила валидации (`umbot/validate`)

Типовой ввод — email, номер, дата — не нужно писать каждый раз: `validate` и `parse` поля
принимают имя встроенного правила. Правило одновременно и проверяет, и преобразует:
`parse: 'number'` вернёт в ответах число, `parse: 'email'` — вычищенный адрес.

| Имя      | Что делает                                 | В ответах                   |
| -------- | ------------------------------------------ | --------------------------- |
| `text`   | непустой текст, границы длины              | строка без крайних пробелов |
| `number` | число (запятая и пробелы-разделители — ок) | число                       |
| `int`    | целое число                                | число                       |
| `date`   | «25.03.1990», «27 декабря», «завтра»       | строка `YYYY-MM-DD`         |
| `time`   | «19:00», «в 19:00», «в 9»                  | строка `HH:MM`              |
| `email`  | адрес email                                | строка                      |
| `phone`  | номер телефона                             | строка                      |
| `url`    | ссылка с протоколом                        | строка                      |
| `yesNo`  | «да» / «нет»                               | `boolean`                   |

Правила с ограничениями (`min`/`max`, `past`/`future`) задаются фабрикой из набора
`validators` — готовая пара `validate`/`parse` подставляется в поле:

```ts
import { validators } from 'umbot/validate';

bot.addForm('registration', {
    fields: [
        // Правило по имени — без опций
        { name: 'email', prompt: 'Укажите email', validate: 'email', parse: 'email' },
        // Правило с опциями: возраст 14–99, в ответах число
        {
            name: 'age',
            prompt: 'Сколько вам лет?',
            validate: validators.int({ min: 14, max: 99 }).validate,
            parse: validators.int({ min: 14, max: 99 }).parse,
        },
    ],
    onComplete: (ctx, answers) => {
        ctx.text = `Спасибо! Ваш email: ${answers.email}, возраст: ${answers.age}`;
    },
});
```

Для `date` доступны ограничения календаря (`validators.date({ past: true })`, `{ min, max }`).
Даты и время под этими правилами разбирают `Nlu.getDate`/`getTime`/`getDateTime`; когда
платформа размечает дату сама, `validators.date` принимает полную календарную дату из NLU.
Для неполных, относительных и несуществующих дат валидатор разбирает текст. «Сегодня» для относительных дат и ограничений — локальная дата
процесса; если сервер живёт в другой таймзоне, чем пользователь, передайте свою дату:
параметром `today` в `Nlu.getDate`/`getDateTime` или опцией `today` (строкой или функцией) в
фабрику `date`.

Свои проверки пишутся так же, как раньше, — функция прямо в поле:

```ts
import type { Bot } from 'umbot';

function registerPromoForm(bot: Bot, hasPromo: (code: string) => Promise<boolean>): void {
    bot.addForm('promo', {
        fields: [
            {
                name: 'promo',
                prompt: 'Промокод?',
                // Асинхронная проверка: строка — текст ошибки, true — ответ принят
                validate: async (value) =>
                    (await hasPromo(value)) ? true : 'Такого промокода нет',
            },
        ],
        onComplete: (ctx) => {
            ctx.text = 'Промокод принят.';
        },
    });
}
```

Неизвестное имя правила логируется предупреждением при первом ответе на поле — опечатку в
конфигурации видно в логах, форма при этом не ломается.

#### Условные переходы: `next` у поля

По умолчанию поля обрабатываются по порядку. `next` задаёт маршрут вручную: строкой — имя
следующего поля, функцией — выбор ветки по ответу пользователя. Пропущенные поля в
`onComplete` не попадают.

```ts
bot.addForm<BotController, { contact: string; time: string; date: string }>('slot', {
    fields: [
        {
            name: 'contact',
            prompt: 'Как с вами связаться?',
            options: ['Звонок', 'Сообщение'],
            // Ветвление по ответу: «Звонок» → спросить дату, иначе — время
            next: (answer) => (answer === 'Звонок' ? 'date' : 'time'),
        },
        { name: 'time', prompt: 'Во сколько?' },
        { name: 'date', prompt: 'На какой день?' },
    ],
    onComplete: (_ctx, answers) => {
        // В answers только contact и пройденная ветка (time или date)
    },
});
```

Вернуть `null` или пустую строку — значит «перейди к следующему по порядку». Несуществующее
имя поля логируется ошибкой при регистрации формы и не ломает её в рантайме.

#### Возврат к предыдущему полю: `back`

Опция `back` включает навигацию назад: реплика-триггер (или кнопка) возвращает пользователя
к предыдущему полю. В вопрос подставляется старое значение — пользователь редактирует его, а
не вводит заново. При ветвлении через `next` возврат сохраняет ответы полей, оставшихся
в истории маршрута. Ответы остальных полей очищаются.

```ts
bot.addForm('booking', {
    // Кнопка «Назад» добавляется к каждому вопросу; её текст возвращает
    // к предыдущему полю, а command задаёт дополнительные слова-триггеры.
    back: { command: ['назад', 'back'], text: '← Назад' },
    fields: [
        { name: 'name', prompt: 'Как вас зовут?' },
        { name: 'city', prompt: 'Откуда вы?' },
    ],
    onComplete: (_ctx, answers) => {
        /* … */
    },
});
// Пользователь ответил «Иван», увидел «Откуда вы?», написал «назад» —
// приложение вернулось к «Как вас зовут?» с подсказкой «(Текущее значение: Иван)».
```

В начале формы шаг назад просто повторяет первый вопрос — за пределы формы триггер не выходит.

```ts
bot.addForm<BotController, { guests: number; time?: string }>('booking', {
    escape: true, // кнопка «Меню» посреди формы выходит из неё
    fields: [
        {
            name: 'guests',
            prompt: (_ctx, context) => `Комната ${String(context.roomId)}. Сколько гостей?`,
            // { value } попадёт в ответы числом; { error } повторит вопрос
            parse: (v) =>
                Number.isInteger(+v) && +v > 0 ? { value: +v } : { error: 'Нужно целое число' },
        },
        { name: 'time', prompt: 'Во сколько?', options: ['Утро', 'Вечер'], optional: true },
    ],
    onComplete: (ctx, answers, context) => {
        ctx.text = `Бронь в комнате ${String(context.roomId)}: ${answers.guests} гостей, ${answers.time ?? 'время любое'}`;
    },
});

const book = bot.defineAction<{ room: string }>('book');
book.handle((data, ctx) => {
    // context доступен в prompt и onComplete: id комнаты не нужно класть в userData
    bot.startForm(ctx, 'booking', { roomId: data.room });
});
```

Значения `parse` и контекст хранятся в `userData` до конца формы, поэтому должны
сериализоваться в JSON (дату возвращайте строкой ISO).

#### Предел попыток ввода: `maxAttempts`

Без лимита поле принимается до верного ответа сколько угодно долго. `maxAttempts` у формы
задаёт предел для всех полей, у поля — перекрывает его: после N неверных ответов **подряд**
на текущее поле форма завершается без `onComplete` — в ветку отказа `onExhausted` (у поля,
иначе у формы), а без колбека пользователь получает `onExhaustedText` («Превышен лимит
попыток ввода. Форма завершена.»).

```ts
declare const supportQueue: { enqueue(answers: Record<string, unknown>): void };

bot.addForm('support', {
    maxAttempts: 3, // предел по умолчанию для всех полей
    fields: [
        { name: 'name', prompt: 'Имя?' },
        {
            name: 'ticket',
            prompt: 'Номер обращения?',
            validate: (v) => v === '42' || 'Нет такого номера',
            maxAttempts: 2, // это поле — жёстче: две попытки
            onExhausted: (ctx, answers) => {
                // Форма к моменту вызова уже завершена; answers — снимок собранного.
                ctx.text = 'Не удалось распознать номер, оператор свяжется с вами.';
                supportQueue.enqueue(answers);
            },
        },
    ],
    onComplete: (ctx, answers) => {
        ctx.text = `Обращение ${answers.ticket} принято, ${answers.name}.`;
    },
});
```

- Счётчик считает **подряд идущие** неверные ответы текущего поля: верный ответ, пропуск
  (`optional`) и «Назад» сбрасывают его. Валидный ответ на последней разрешённой попытке
  принимается как обычно.
- Исчерпание завершает форму до вызова `onExhausted`: колбек может перезапустить форму
  (`bot.startForm`) или записать частичные ответы.
- Без `maxAttempts` (у поля и у формы) поведение прежних версий — неограниченный повтор.
  Невалидное значение (`0`, дробное) предупреждает в логе при регистрации и не ограничивает
  попытки.

> Промежуточные ответы хранятся в `userData.__formdata_<имя>`, контекст — в
> `userData.__formctx_<имя>`, служебные история переходов и счётчик попыток — в
> `userData.__formmeta_<имя>` (в `context` колбеков они не попадают). После заполнения или
> отмены формы поле получает значение `null`, а не удаляется: Алиса убирает поле из
> `user_state_update` только при значении `null`, удалённое через `delete` поле осталось бы
> в состоянии пользователя.

> `removeForm('registration')` удаляет форму и все её внутренние шаги. Шаг формы называется
> `__form_<имя>_<число>`, поэтому `removeForm('user')` не задевает шаги формы `user_2`.

Форма собирает ответ из текста, кнопок и карточек; сами компоненты и правила их сборки
разобраны дальше.

## Компоненты

Ответ редко состоит из одного текста. Кнопки, карточки, звуки и данные NLU живут в
контроллере и создаются лениво — при первом обращении. Адаптер платформы преобразует их в
формат своей платформы, поэтому один и тот же обработчик отдаёт кнопки Telegram и Алисе.
Компоненты не отправляют сообщения сами: они только наполняют ответ.

### Buttons

Компонент для работы с кнопками интерфейса. Кнопка заменяет ручной ввод нажатием:
callback-кнопка возвращает свой payload новым запросом, кнопка-ссылка открывает URL на
стороне платформы. Ряды задаются `row()`: без него каждая кнопка попадёт в отдельную строку.
Лимиты платформ различаются: Telegram — 8 кнопок в ряд и до 40, VK — 5 в ряд и до 10 в umbot
(сама платформа принимает до 40 кнопок в клавиатуре чата — 10 рядов по 5), MAX —
7 в ряд (3 с `link`/`open_app`/`request_geo_location`/`request_contact`) и до 30 рядов (до 210
кнопок с `row()`; без `row()` каждая кнопка — отдельный ряд, поэтому до 30), Viber — 6 колонок
и до 24 рядов (до 144 кнопок), карточки `rich_media` — 6×7 (до 7 рядов). Ряды сверх лимита или
кнопки сверх максимума отбрасываются с предупреждением в лог.

```ts
bot.addCommand('product', ['товар'], (_, ctx) => {
    ctx.text = 'Кружка «Север»';
    // Две кнопки в одном ряду: row() закрывает ряд, следующая кнопка идёт ниже
    ctx.buttons
        .addBtn('В корзину', null, { action: 'buy', item: 'mug' })
        .addBtn('Отзывы', null, { action: 'reviews' })
        .row()
        // Кнопка-ссылка открывает URL на стороне платформы, payload ей не нужен
        .addLink('Сайт', 'https://example.com');
});
```

#### Свойства

| Свойство | Тип              | Описание                                      |
| -------- | ---------------- | --------------------------------------------- |
| buttons  | IButtonType[]    | Массив кнопок в порядке добавления            |
| B_LINK   | boolean (static) | Флаг `hide` для кнопки-ссылки (`false`)       |
| B_BTN    | boolean (static) | Флаг `hide` для интерактивной кнопки (`true`) |

#### Методы

| Метод         | Параметры                                                                                       | Возвращаемое значение | Описание                                                                                                                                                                                              |
| ------------- | ----------------------------------------------------------------------------------------------- | --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| addBtn        | title: string \| null, url?: string \| null, payload?: TButtonPayload, options?: IButtonOptions | this                  | Добавление кнопки. Пустые и пробельные заголовки игнорируются и сохраняют флаг `remove()`                                                                                                             |
| addLink       | title: string \| null, url?: string, payload?: TButtonPayload, options?: IButtonOptions         | this                  | Добавление кнопки-ссылки                                                                                                                                                                              |
| row           | -                                                                                               | this                  | Завершает ряд: следующие кнопки пойдут в новую строку (Telegram, VK, MAX, Viber). Кнопки до первого вызова — первый ряд; без вызова каждая кнопка — отдельной строкой                                 |
| getButtons    | buttonProcessing: TButtonProcessing                                                             | T \| null             | Получение массива кнопок, адаптированного под платформу                                                                                                                                               |
| getButtonJson | buttonProcessing: TButtonProcessing                                                             | string \| null        | JSON-представление кнопок для платформы                                                                                                                                                               |
| clear         | -                                                                                               | void                  | Очистка всех кнопок (начать список заново; уже показанная клавиатура не снимается)                                                                                                                    |
| remove        | -                                                                                               | this                  | Просит платформу убрать ранее показанную клавиатуру. Актуально для Telegram (reply-клавиатура) и VK, где клавиатура «прилипает» к диалогу; на остальных платформах вызов безопасен и ничего не меняет |
| isRemove      | -                                                                                               | boolean               | (getter) `true`, если вызван `remove()` и клавиатуру нужно убрать                                                                                                                                     |
| setAppContext | appContext: AppContext                                                                          | this                  | Обновление контекста приложения (используется при переиспользовании контроллера)                                                                                                                      |

На голосовых платформах (Алиса, Маруся, SmartApp) ряды не поддерживаются: `row()` не влияет
на ответ, кнопки отправляются плоским списком.

По умолчанию `platformParams.utm_text` — пустая строка, поэтому `addLink` и URL-кнопки сохраняют
адрес без изменений. Стандартные UTM-метки включаются явно:
`setPlatformParams({ utm_text: null })`; своя строка заменяет `utm_source`/`utm_medium`/`utm_campaign`.

#### Опции кнопок по платформам

Помимо общих полей, `options` читает адаптер платформы:

| Платформа | Опции                                                                                                                                                                                                            |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| VK        | `_group` (строка или число) — кнопки одной группы встают в один ряд; `color: 'primary' \| 'secondary' \| 'positive' \| 'negative'`                                                                               |
| Telegram  | `request_contact` / `request_location` (bool); `style` — стиль inline-кнопки (`TG_STYLE_PRIMARY`/`TG_STYLE_SUCCESS`/`TG_STYLE_DANGER`, Bot API 9.4+; другие значения адаптер пропускает с warn); `inline` (bool) |
| Viber     | `ActionType: 'reply' \| 'open-url' \| 'location-picker' \| 'share-phone'`                                                                                                                                        |

### Card

Компонент для работы с карточками и галереями. Карточка нужна, когда ответ — не строка, а
визуальный блок: изображение с заголовком, описанием и кнопкой. Один `addImage` даёт
обычную карточку, несколько — галерею; `addOneImage` оставляет всегда одно изображение.

```ts
bot.addCommand('promo', ['акция'], (_, ctx) => {
    ctx.text = 'Скидка 20% до конца недели';
    // Карточка: изображение, заголовок, описание и кнопка элемента.
    // Путь к файлу адаптер загрузит на платформу (и закэширует токен)
    ctx.card.addImage('./images/promo.jpg', 'Скидка 20%', 'Промокод WEEK20', {
        title: 'Забрать',
        payload: { action: 'claim' },
    });
});
```

#### Свойства

| Свойство      | Тип             | Описание                                                                                            |
| ------------- | --------------- | --------------------------------------------------------------------------------------------------- |
| title         | string \| null  | Заголовок карточки/галереи (задаётся `setTitle`)                                                    |
| desc          | string \| null  | Описание карточки/галереи (задаётся `setDescription`)                                               |
| images        | IImageType[]    | Элементы карточки: изображение, заголовок, описание и необязательная кнопка `button`                |
| button        | Buttons         | Общие кнопки карточки (`addButton`)                                                                 |
| isOne         | boolean         | Показать только первый элемент (`addOneImage` выставляет `true`)                                    |
| isUsedGallery | boolean         | Режим галереи: адаптер объединяет изображения в галерею/медиагруппу                                 |
| template      | unknown \| null | Готовый шаблон платформы без преобразования адаптером (ответственность за формат — на разработчике) |

#### Методы

| Метод          | Параметры                                                                      | Возвращаемое значение | Описание                                                                                   |
| -------------- | ------------------------------------------------------------------------------ | --------------------- | ------------------------------------------------------------------------------------------ |
| addImage       | image: string \| null, title?: string, desc?: string, button?: TButton \| null | this                  | Добавление изображения/элемента (4-й параметр — кнопка элемента)                           |
| addOneImage    | image: string \| null, title?: string, desc?: string, button?: TButton \| null | this                  | Оставляет одно изображение: удаляет ранее добавленные, не очищая остальные поля карточки   |
| setTitle       | title: string                                                                  | this                  | Установка заголовка (перезаписывает предыдущий)                                            |
| setDescription | description: string                                                            | this                  | Установка описания (перезаписывает предыдущее)                                             |
| addButton      | button: TButton                                                                | this                  | Добавление кнопки к элементу карточки                                                      |
| getCards       | cardProcessing: TCardProcessing\<TResult\>, controller: BotController          | TResult               | Карточка в формате платформы; асинхронный процессор возвращает Promise — нужен `await`     |
| clear          | -                                                                              | void                  | Полная очистка ответа: изображения, заголовок, описание, template, кнопки карточки и флаги |
| setAppContext  | appContext: AppContext                                                         | this                  | Обновление контекста приложения (используется при переиспользовании контроллера)           |

### Sound

Компонент для работы со звуками. Поддерживает стандартные звуки платформ (Алиса, Маруся) и
пользовательские аудиофайлы. Стандартный звук вставляется в текст ключом из `SoundConstants`;
свои звуки описываются парой «ключ — список файлов», и ключ заменяется при обработке ответа.

```ts
import { SoundConstants } from 'umbot';

// Стандартный звук: ключ уже известен адаптеру Алисы и Маруси
bot.addCommand('coin', ['монетка'], (_, ctx) => {
    ctx.text = `Вы выиграли ${SoundConstants.S_AUDIO_GAME_8_BIT_COIN}`;
});

// Свой звук: ключ #myKey# заменится на аудио при обработке ответа.
// Набор sounds относится ко всему ответу, поэтому задавайте его один раз
bot.addCommand('bell', ['звонок'], (_, ctx) => {
    ctx.sound.sounds = [{ key: '#myKey#', sounds: ['<speaker audio="alice-xxx">'] }];
    ctx.text = 'Внимание, звонок #myKey#';
});
```

#### Свойства

| Свойство            | Тип      | Описание                                                      |
| ------------------- | -------- | ------------------------------------------------------------- |
| sounds              | ISound[] | Массив пользовательских звуков                                |
| isUsedStandardSound | boolean  | Использовать стандартные звуки платформы (по умолчанию: true) |

#### Методы

| Метод     | Параметры                                                                                     | Возвращаемое значение | Описание                                              |
| --------- | --------------------------------------------------------------------------------------------- | --------------------- | ----------------------------------------------------- |
| getSounds | text: string \| null, soundProcessing: TSoundProcessing\<TResult\>, controller: BotController | Promise\<TResult\>    | Получение текста со встроенными звуками для платформы |

#### Поддержка по платформам

| Платформа       | Стандартные звуки | Кастомные звуки                    | Эффекты `S_EFFECT_*`                            | Паузы |
| --------------- | ----------------- | ---------------------------------- | ----------------------------------------------- | ----- |
| Алиса           | да                | да (через `<speaker audio="...">`) | да                                              | да    |
| Маруся          | да                | да                                 | нет                                             | да    |
| SmartApp        | нет               | нет                                | нет                                             | нет   |
| Telegram/VK/MAX | нет               | да (загружается как аудио)         | нет (TTS через SpeechKit, отдельным сообщением) | нет   |
| Viber           | нет               | нет                                | нет (tts при пустом text уходит как текст)      | нет   |

Готовые константы эффектов фреймворк подставляет только для Алисы. Сырые SSML-теги в `tts`
у Маруси передаются как есть, у SmartApp — с типом `application/ssml`, но поддержка конкретных
тегов зависит от TTS платформы.

### Nlu

Компонент для работы с сущностями, которые платформа (или плагин) извлекла из текста
пользователя. Разбирать «завтра в 19:00» и «+7 900 000-00-00» регулярками самостоятельно
долго и хрупко: NLU-компонент отдаёт готовые сущности платформы и умеет разбирать
дату/время/телефон в обычном тексте. Доступен в контроллере: в наследнике — `this.nlu`,
в callback — `ctx.nlu` (инициализируется лениво). Данные заполняются адаптером платформы из
запроса (например, Алиса присылает их в `request.nlu`); если платформа NLU не предоставляет,
данные можно заполнить вручную через `setNlu()`.

Поддержка возможностей зависит от платформы:

| Возможность                                  | Алиса | Маруся | SmartApp | Telegram | VK  | Viber | MAX |
| -------------------------------------------- | ----- | ------ | -------- | -------- | --- | ----- | --- |
| FIO, GEO, DateTime, Number                   | да    | да     | нет      | нет      | нет | нет   | нет |
| Кастомные интенты (`nlu.getIntent`)          | да    | да     | нет\*    | нет      | нет | нет   | нет |
| `getUserName()`                              | нет   | нет    | нет      | да       | да  | да    | да  |
| `isIntentConfirm/Reject` (через userCommand) | да    | да     | да       | да       | да  | да    | да  |
| `getLink/getPhone/getEMail` (regex, static)  | да    | да     | да       | да       | да  | да    | да  |

\* У SmartApp интент приходит в `payload.intent` и попадает в `ctx.oldIntentName`, а не в
`nlu.intents` — `getIntent()` для SmartApp всегда вернёт `null`.

Все методы извлечения сущностей возвращают дискриминируемый union: при `status: false`
поля `result` не существует, поэтому код с проверкой `status` получает непустой результат.

```ts
interface INluResultFound<T = object> {
    readonly status: true;
    readonly result: T; // найденные значения
}

interface INluResultNotFound {
    readonly status: false;
}

type INluResult<T = object> = INluResultFound<T> | INluResultNotFound;

declare const text: string;

// Пример: до union приходилось писать res.result?.[0] даже после проверки статуса
const res = Nlu.getLink(text);
if (res.status) {
    console.log(res.result[0]); // result есть только у найденного варианта
}
```

#### Константы типов сущностей

| Константа              | Значение            | Описание        |
| ---------------------- | ------------------- | --------------- |
| `Nlu.T_FIO`            | `'YANDEX.FIO'`      | ФИО             |
| `Nlu.T_GEO`            | `'YANDEX.GEO'`      | Геолокация      |
| `Nlu.T_DATETIME`       | `'YANDEX.DATETIME'` | Дата и время    |
| `Nlu.T_NUMBER`         | `'YANDEX.NUMBER'`   | Число           |
| `Nlu.T_INTENT_CONFIRM` | `'YANDEX.CONFIRM'`  | Интент согласия |
| `Nlu.T_INTENT_REJECT`  | `'YANDEX.REJECT'`   | Интент отказа   |
| `Nlu.T_INTENT_HELP`    | `'YANDEX.HELP'`     | Интент помощи   |
| `Nlu.T_INTENT_REPEAT`  | `'YANDEX.REPEAT'`   | Интент повтора  |

#### Методы

| Метод           | Параметры                         | Возвращаемое значение        | Описание                                                                                                                          |
| --------------- | --------------------------------- | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| getFio          | -                                 | INluResult\<INluFIO[]\>      | ФИО из текста (`first_name`, `last_name`, `patronymic_name`)                                                                      |
| getGeo          | -                                 | INluResult\<INluGeo[]\>      | Геолокация (`country`, `city`, `street`, `house_number`, `airport` и др.)                                                         |
| getDateTime     | -                                 | INluResult\<INluDateTime[]\> | Дата и время (`year`, `month`, `day`, `hour`, `minute` + флаги `*_is_relative`)                                                   |
| getNumber       | -                                 | INluResult\<number[]\>       | Числа из текста                                                                                                                   |
| getUserName     | -                                 | INluThisUser \| null         | Информация о текущем пользователе (`first_name`, `last_name`, `username`), если платформа её прислала                             |
| isIntentConfirm | userCommand?: string              | boolean                      | Проверка интента согласия; если интента нет и передан текст — дополнительная проверка по словам согласия («да», «конечно» и т.п.) |
| isIntentReject  | userCommand?: string              | boolean                      | Проверка интента отказа; аналогичная запасная проверка по словам отказа («нет», «не хочу» и т.п.)                                 |
| isIntentHelp    | -                                 | boolean                      | Проверка интента помощи                                                                                                           |
| isIntentRepeat  | -                                 | boolean                      | Проверка интента повтора                                                                                                          |
| getIntents      | -                                 | INluIntents \| null          | Все интенты запроса                                                                                                               |
| getIntent       | intentName: string                | INluIntent \| null           | Конкретный интент по имени (например, `'YANDEX.CONFIRM'`)                                                                         |
| getNluValue     | -                                 | INlu                         | Сырой объект NLU                                                                                                                  |
| setNlu          | nlu: INlu, isClearCache?: boolean | void                         | Установка данных NLU; `isClearCache: true` сбрасывает кэш извлечённых сущностей                                                   |

#### Статические методы

Работают с произвольным текстом и не требуют данных от платформы. Пригодятся для проверки
пользовательского ввода в формах, поиска контактов в сообщении и разбора дат в обычном чате.

| Метод           | Параметры                     | Возвращаемое значение  | Описание                                                            |
| --------------- | ----------------------------- | ---------------------- | ------------------------------------------------------------------- |
| Nlu.getLink     | query: string                 | INluResult\<string[]\> | Извлечение ссылок из текста                                         |
| Nlu.getPhone    | query: string                 | INluResult\<string[]\> | Извлечение телефонных номеров                                       |
| Nlu.getEMail    | query: string                 | INluResult\<string[]\> | Извлечение email-адресов в пределах RFC 5321                        |
| Nlu.getDate     | query: string, today?: string | INluResult\<string\>   | Дата в `YYYY-MM-DD`; `today` — точка отсчёта для «завтра»/«сегодня» |
| Nlu.getTime     | query: string                 | INluResult\<string\>   | Время в `HH:MM`                                                     |
| Nlu.getDateTime | query: string, today?: string | INluResult\<string\>   | Дата и время одной строкой ISO                                      |

```ts
import type { BotController } from 'umbot';
import { Nlu } from 'umbot';

// Разбор ФИО, которое платформа уже разметила (нативный NLU Алисы)
function replyWithName(ctx: BotController): void {
    const fio = ctx.nlu.getFio();
    const firstName = fio.status ? fio.result[0]?.first_name : null;
    ctx.text = firstName ? `Приятно познакомиться, ${firstName}!` : 'Как вас зовут?';
}

// Статический разбор не зависит от платформы: телефон и дата из обычного текста
function parseContact(text: string): string | null {
    const phone = Nlu.getPhone(text);
    if (phone.status) return phone.result[0] ?? null;

    const date = Nlu.getDate(text);
    return date.status ? date.result : null;
}
```

### Navigation

Размер страницы задаётся положительным безопасным целым числом. Для других значений используется 5. Поиск по странице учитывает строковые и числовые поля и предпочитает точное совпадение похожему.

Компонент для постраничной навигации по спискам. Длинный список не помещается в одно
сообщение и упирается в лимит платформы; `Navigation` режет его на страницы и считает
подписи кнопок. Это пагинация одного списка, а не переходы между экранами меню — для меню
«раздел → подраздел → назад» есть
[`bot.defineMenu`](#меню-из-экранов-definemenu); список можно показать внутри экрана меню
через `onShow`. Экземпляр не хранит состояние между запросами: номер страницы сохраняйте в
`userData` и восстанавливайте в `thisPage`.

```ts
import { Navigation } from 'umbot';

const nav = new Navigation<{ title: string }>(3);
const elements = ['Pixel', 'Galaxy', 'iPhone', 'Xperia', 'Nokia'].map((title) => ({ title }));

// Получение элементов текущей страницы
const page = nav.getPageElements(elements);

// Навигация по командам: thisPage сдвигается на «дальше»/«назад»
nav.getPageElements(elements, 'дальше'); // следующая страница
nav.getPageElements(elements, 'назад'); // предыдущая страница

// Поиск идёт только на текущей странице. На первой странице есть iPhone.
const item = nav.selectedElement(elements, 'iPhon', ['title']); // { title: 'iPhone' }
```

Если номер элемента не задан, точное написание имеет приоритет даже в конце страницы.
Из вариантов со сходством от 75% выбирается лучший, при равенстве — первый. Если ни один
вариант не набрал 75%, метод возвращает `null`.

Полноценная пагинация в обработчике: восстановить страницу из `userData`, получить элементы,
сохранить новую страницу и нарисовать кнопки.

```ts
import { Navigation } from 'umbot';

declare function loadItems(): string[];

const nav = new Navigation(5);
// Подписи пагинации становятся слотами: нажатие кнопки приходит тем же текстом
const pageSlots = ['список', 'дальше 👉', '👈 назад'];

bot.addCommand('list', pageSlots, (_, ctx) => {
    const items = loadItems();
    // Экземпляр Navigation не хранит состояние: страница живёт в userData
    nav.thisPage = Number(ctx.userData.listPage ?? 0);
    const page = nav.getPageElements(items, ctx.userCommand ?? '');
    ctx.userData.listPage = nav.thisPage;

    ctx.text = page.join('\n');
    for (const label of nav.getPageNav()) {
        ctx.buttons.addBtn(label);
    }
});
```

#### Методы Navigation

| Метод             | Параметры                                                                                    | Возвращаемое значение | Описание                                                                                                                                                                                               |
| ----------------- | -------------------------------------------------------------------------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `getPageElements` | `elements?: T[] \| null`, `text?: string`                                                    | `T[]`                 | Элементы текущей страницы; без `elements` — последний переданный список (мутирует `thisPage` при "дальше"/"назад")                                                                                     |
| `selectedElement` | `elements: T[] \| null`, `text: string`, `keys?: TKeys \| null`, `thisPage?: number \| null` | `T \| null`           | Поиск элемента по значению (по номеру или по похожести текста) — только среди элементов текущей страницы. Поздние параметры при пропуске передавайте явно как `null`                                   |
| `getPageNav`      | `isNumber?: boolean`                                                                         | `string[]`            | Подписи кнопок пагинации: `['Дальше 👉']`/`['👈 Назад', 'Дальше 👉']` или `['[1]', '2', '3']` — «Назад» не отдаётся на первой странице, «Дальше» — на последней; при единственной странице — `['[1]']` |
| `getPageInfo`     | -                                                                                            | `string`              | Информация о текущей странице: `"N страница из M"` (при единственной странице — пустая строка)                                                                                                         |
| `getMaxPage`      | `elements?: T[] \| null`                                                                     | `number`              | Количество страниц                                                                                                                                                                                     |
| `numberPage`      | `text: string`                                                                               | `boolean`             | Распознать команду вида `"2 страница"` и перейти                                                                                                                                                       |

#### Свойства

| Свойство             | Тип      | Описание                           |
| -------------------- | -------- | ---------------------------------- |
| `thisPage`           | `number` | Номер текущей страницы (0-indexed) |
| `maxVisibleElements` | `number` | Максимум элементов на странице     |

### Утилиты для кнопок

`getButton()` создаёт интерактивную кнопку, а `getLinkButton()` — кнопку-ссылку.
Обе функции экспортируются из `umbot` и возвращают `null`, если передать `title: null`.
Внутри обработчика удобнее добавлять кнопки через `ctx.buttons`. Эти функции подходят,
когда нужен отдельный объект кнопки, например для формирования собственного компонента.

```text
getButton<TPayload = TBtnPayload>(
    appContext: AppContext,
    title: string | null,
    url?: string | null,
    payload?: TPayload | null,
    options?: IButtonOptions,
): IButtonType<TPayload> | null

getLinkButton<TPayload = TBtnPayload>(
    appContext: AppContext,
    title: string | null,
    url?: string | null,
    payload?: TPayload | null,
    options?: IButtonOptions,
): IButtonType<TPayload> | null
```

URL по умолчанию пуст, `payload` равен `null`, `options` — `{}`.
См. [примеры кнопок в обработчике](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/GUIDE#кнопки-и-действия).

`initButton(button, buttons)` добавляет кнопку в готовый `Buttons`: строку — как `addBtn(title)`,
объект `{ title?, text?, url?, payload?, options? }` — с соответствующими полями. Функция нужна,
когда кнопка уже описана объектом `TButton` (например, пришла из конфигурации), а не собирается
по частям.

```text
initButton(
    button: TButton,
    buttonInst: Buttons,
): void
```

### Утилита для изображений

`getImage()` создаёт описание изображения для карточки. Если `image` содержит URL
или путь к существующему файлу, функция заполняет `imageDir`. Для уже загруженного
изображения передайте токен и `isToken: true`. Функция возвращает `null`, если изображение
и заголовок пусты, а также при распознанном недоступном пути или некорректном URL.
Для относительного пути используйте префикс `./`, чтобы отличить его от токена.

```text
getImage(
    appContext: AppContext,
    image: string | null,
    title: string,
    desc?: string,
    button?: TButton | null,
    isToken?: boolean,
): IImageType | null
```

По умолчанию `desc` пуст, `button` равен `null`, `isToken` — `false`.
См. [примеры сборки карточек](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/GUIDE#карточки-изображения-и-звук).

## Настройка приложения

Поведение приложения задают два объекта. Конфигурация (`IAppConfig`) — инфраструктура:
хранилище, файлы, токены, режим и лимиты. Параметры (`IAppParam`) — то, что видит
пользователь: приветствие, помощь, интенты. Оба передаются частично: `setAppConfig` и
`setPlatformParams` дополняют текущие значения, поэтому повторный вызов с одним полем не
сбрасывает остальные.

### IAppConfig

Конфигурация приложения. Значения по умолчанию рассчитаны на локальный запуск; для прода
важны хранилище, токены и формат логов. Полное описание каждого поля и примеры — в
[Конфигурации](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/configuration#конфигурация-приложения-iappconfig).

| Поле                         | Тип                             | По умолчанию                  | Назначение                                                                                                                                                                                |
| ---------------------------- | ------------------------------- | ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `error_log`                  | `string`                        | `<cwd>/logs`                  | Директория для `error.log` и `warn.log`                                                                                                                                                   |
| `json`                       | `string`                        | `<cwd>/json`                  | Директория файлов `FileAdapter` и временных данных                                                                                                                                        |
| `db`                         | `IAppDB`                        | пустые поля                   | Параметры подключения к базе (`host`, `user`, `pass`, `database`)                                                                                                                         |
| `dbTables`                   | `readonly IDbTableSchema[]`     | `[]`                          | Таблицы своих моделей: создаются `ensureSchema()` вместе со встроенными                                                                                                                   |
| `isLocalStorage`             | `boolean`                       | `false`                       | Хранить `userData` в локальном хранилище платформы вместо БД                                                                                                                              |
| `memorySession`              | `IMemorySessionConfig \| false` | до 10 000 разговоров, 24 часа | Сессия `userData` в памяти процесса; работает только при `isLocalStorage: true`, если платформа не хранит состояние и БД не подключена                                                    |
| `turnConcurrency`            | `ITurnConcurrency`              | `'wait'`                      | Что делать, когда предыдущий запрос того же разговора ещё выполняется                                                                                                                     |
| `conversationKey`            | `(controller) => string`        | «пользователь + чат»          | Свой ключ состояния и очереди вместо стандартного                                                                                                                                         |
| `webhookAckTimeout`          | `number`                        | `0`                           | Верхний срок раннего HTTP-ack, мс; `0` отключает конфигурационный предел; положительная дробь округляется вниз до целого ≥ 1, значение больше 2^31−1 мс ограничивается этим пределом      |
| `shutdownTimeoutMs`          | `number`                        | `10000`                       | Предел graceful shutdown по SIGTERM/SIGINT, мс                                                                                                                                            |
| `deliveryDedupSize`          | `number`                        | `10000`                       | Сколько доставок помнит дедупликация (100…1 000 000); запись живёт час, но буфер сокращает окно при высокой нагрузке. Повтор внутри окна получает тот же ответ, обработчик не запускается |
| `deliveryDedupResponseBytes` | `number`                        | `16 МиБ`                      | Бюджет памяти на ответы, которые дедупликация воспроизводит повторам (один ответ — до 64 КБ)                                                                                              |
| `logFormat`                  | `'text' \| 'json'`              | `'text'`                      | `'json'` — построчный JSON для агрегаторов (Loki/ELK/Datadog)                                                                                                                             |
| `middlewareErrorMode`        | `'skip' \| 'fail'`              | `'skip'`                      | Ошибка в цепочке middleware: `'skip'` — обработчик не запускается, ответ 200, ошибка в лог и хуки; `'fail'` — исключение наружу (5xx/отклонение `run()`)                                  |
| `autoTyping`                 | `boolean`                       | `false`                       | Ядро само показывает «печатает» при приёме запроса (capability `sendTyping` адаптера)                                                                                                     |
| `nluTimeoutMs`               | `number`                        | `5000`                        | Предел ожидания асинхронного NLU-провайдера; `0` — без предела; положительная дробь округляется вниз до целого ≥ 1, значение больше 2^31−1 мс ограничивается этим пределом                |
| `diagnostics`                | `IDiagnosticsConfig`            | выключена                     | Явно включаемая диагностика запросов                                                                                                                                                      |
| `env`                        | `string`                        | `''`                          | Путь к `.env` или `'local'` для `process.env`                                                                                                                                             |
| `tokens`                     | `ITokenPlatform`                | `{}`                          | Токены платформ; обычно задаются через `.env`                                                                                                                                             |

Если `isLocalStorage: true`, но платформа не хранит состояние и БД не подключена, `userData`
живёт в памяти процесса (`memorySession`). Такое хранилище теряется при перезапуске и не
разделяется между репликами — для рабочего приложения подключите БД.

### IAppParam

Параметры приложения для платформ: приветствие, помощь и интенты. `welcome_text` — запасной
ответ на первый запрос (`messageId === 0`), когда ни один интент не совпал, fallback не
зарегистрирован и команда `welcome` не зарегистрирована; `help_text` — ответ на интент `help`
(или запасной текст для него); `empty_text` — когда не нашлось ни команды, ни интента, ни fallback.

```ts
interface IAppParam {
    isAuthUser?: boolean; // Алиса: ID пользователя вместо ID экземпляра приложения
    welcome_text?: string | string[]; // Текст приветствия
    help_text?: string | string[]; // Текст помощи
    empty_text?: string | string[]; // Текст при отсутствии подходящих команд
    intents: IAppIntent[] | null; // Массив интентов
    utm_text?: string | null; // UTM-метка для ссылок
}
```

Интенты — альтернатива командам, когда текст нужно сопоставлять регуляркой или набором
слов. `is_pattern: true` включает режим регулярных выражений. В `strict_prod` опасные слоты
(ReDoS) отбрасываются с записью в лог: у интента с `is_pattern: true` проверяются все слоты,
без флага — только слоты-`RegExp`; интент остаётся с безопасными слотами, а если опасны все —
не сохраняется.

```ts
bot.setPlatformParams({
    welcome_text: 'Привет! Чем помочь?',
    help_text: ['Напишите «каталог»', 'Статус заказа — «заказ»'],
    // Регулярка без учёта регистра: userCommand уже в нижнем регистре
    intents: [{ name: 'greeting', slots: ['\\bпривет\\b'], is_pattern: true }],
});
```

### IUserData

Интерфейс для хранения пользовательских данных. Это обычный объект, который сохраняется
после ответа и загружается в следующем запросе; поля добавляйте свои. Значения должны
сериализоваться в JSON — даты храните строкой, классы и функции не сохранятся.

```ts
interface IUserData {
    oldIntentName?: string | null; // Название предыдущего интента (null при сбросе)
    [key: string]: unknown; // Дополнительные данные
}
```

## Константы

### Стандартные интенты

```ts
const WELCOME_INTENT_NAME = 'welcome'; // Интент приветствия
const HELP_INTENT_NAME = 'help'; // Интент помощи
const WELCOME_INTENT_SLOTS = ['привет', 'здравст']; // Слоты приветствия по умолчанию
const HELP_INTENT_SLOTS = ['помощь', 'что ты умеешь']; // Слоты помощи по умолчанию
const FALLBACK_COMMAND = '*'; // Команда-заглушка (вызывается при отсутствии совпадений)
```

`WELCOME_INTENT_SLOTS` и `HELP_INTENT_SLOTS` — готовые слоты стандартных интентов. Их удобно
добавлять к своим: `bot.addCommand(WELCOME_INTENT_NAME, ['/start', ...WELCOME_INTENT_SLOTS], cb)`.
Свой массив `intents` в `setPlatformParams` заменяет список целиком — добавьте `welcome`/`help`
вручную, если они нужны.

> `bot.addCommand(FALLBACK_COMMAND, [], cb)` работает, потому что fallback ищется конвейером отдельно: после
> команд и интентов из `setPlatformParams`, если ни один из них не подошёл.
> Обычная команда с пустым массивом слотов **не зарегистрируется**: `addCommand('myCmd', [], cb)` не создаст
> триггеров, а в `warn.log` появится предупреждение с именем команды. Исключение — `welcome`/`help`, для которых
> фреймворк подставляет дефолтные слоты при пустом списке.

### Константы платформ

| Константа     | Значение      | Назначение                                                     |
| ------------- | ------------- | -------------------------------------------------------------- |
| `T_ALISA`     | `'alisa'`     | Идентификатор платформы Алиса                                  |
| `T_MARUSIA`   | `'marusia'`   | Маруся                                                         |
| `T_SMART_APP` | `'smart_app'` | Сбер SmartApp                                                  |
| `T_TELEGRAM`  | `'telegram'`  | Telegram                                                       |
| `T_VK`        | `'vk'`        | ВКонтакте                                                      |
| `T_VIBER`     | `'viber'`     | Viber                                                          |
| `T_MAX_APP`   | `'max_app'`   | MAX                                                            |
| `T_AUTO`      | `'auto'`      | Тип приложения по умолчанию: платформа определяется по запросу |

## Модели

`userData` покрывает состояние пользователя, но приложению нужны и собственные таблицы:
топ игроков, каталог, заявки. Для них есть слой моделей: класс описывает таблицу, поля и
правила, а адаптер БД переводит операции в запросы. Встроенные `UsersData`, `ImageTokens`
и `SoundTokens` устроены так же.

### Model

Базовый класс для работы с данными в БД. Наследуйтесь для создания кастомных моделей (таблиц лидеров, каталогов и т.д.).

```ts
import {
    Model,
    type AppContext,
    type BotController,
    type IModelRules,
    type IModelState,
} from 'umbot';

interface IScoreState extends IModelState {
    userId: string | null;
    score: number | string | null; // string допускает текстовую метку поля (attributeLabels)
}

const RULES: IModelRules[] = [
    { name: ['userId'], type: 'string', max: 250 },
    { name: ['score'], type: 'integer' },
];

export class ScoreModel extends Model<IScoreState> {
    public static readonly TABLE_NAME = 'Scores';

    constructor(appContext: AppContext) {
        super(appContext);
        // Начальные значения: модель не должна падать на пустой записи
        this.state = { userId: null, score: null };
    }

    rules() {
        return RULES;
    }

    attributeLabels() {
        // Метка 'ID'/'id' определяет первичный ключ автоматически
        return { userId: 'ID', score: 'Score' };
    }

    tableName() {
        return ScoreModel.TABLE_NAME;
    }
}

async function incrementScore(ctx: BotController): Promise<boolean> {
    const score = new ScoreModel(ctx.appContext);
    if (ctx.userId === null) return false;
    score.state.userId = String(ctx.userId);

    // whereOne загружает найденную запись в state: обновляем и сохраняем
    if (await score.whereOne({ userId: score.state.userId })) {
        score.state.score = Number(score.state.score) + 1;
        return score.update();
    }

    // Записи ещё нет — вставляем новую
    score.state.score = 1;
    return score.add();
}
```

#### Методы Model

| Метод                   | Возвращает           | Описание                                                                                                                                            |
| ----------------------- | -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `add()`                 | `Promise<boolean>`   | Вставка новой записи; FileAdapter возвращает `false`, если запись с таким ключом уже есть                                                           |
| `update()`              | `Promise<boolean>`   | Обновление записи по ключу из `state`                                                                                                               |
| `remove()`              | `Promise<boolean>`   | Удаление записи по ключу из `state`                                                                                                                 |
| `whereOne(where?)`      | `Promise<boolean>`   | Поиск одной записи; найденная запись загружается в `state`                                                                                          |
| `where(where?, isOne?)` | `Promise<IModelRes>` | Поиск записей: `{ status: true, data: строки[] }`. Пустая выборка: `FileAdapter` — `status: false`, `MongoAdapter` — `status: true` и пустой `data` |
| `query(callback)`       | зависит от адаптера  | Сырой запрос драйвером; callback возвращает `IModelRes` (`{ status, data }`). У FileAdapter возвращает `null`                                       |
| `save(isNew?)`          | `Promise<boolean>`   | `isNew=true` — вставка; иначе сохранение существующей записи или вставка, если её ещё нет (upsert)                                                  |

#### Условия `where()` / `whereOne()`

Условие — объект «поле: значение»: `where({ userId: '42', status: 'active' })` найдёт записи, у которых **все**
перечисленные поля равны значениям. Без аргумента возвращаются все записи таблицы. Строка вида
``'`age`=25 `status`="active"'`` — тот же объект в текстовой записи (числа из строки становятся числами).

Сравнение с диапазоном и списком зависит от адаптера:

| Адаптер              | Точное совпадение   | Операторы (`$gt`, `$lt`, `$in`, `$ne`, `$regex`, `$or` …)                                                                         |
| -------------------- | ------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `FileAdapter`        | да, строго по `===` | нет: условие с оператором не совпадёт ни с одной записью                                                                          |
| `MongoAdapter`       | да                  | да — операторы сравнения MongoDB; `$where`, `$function` и незнакомые операторы отклоняются (запрос не выполнится, причина в логе) |
| внешние (knex, YDB…) | да                  | см. документацию адаптера                                                                                                         |

```ts
// expenses — модель вашего проекта с полями userId и createdAt
declare const expenses: Model<{ userId: string | null; createdAt: number | null }>;
const weekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
// $gt понимает MongoAdapter; FileAdapter такое условие не сопоставит
const res = await expenses.where({ userId: String(ctx.userId), createdAt: { $gt: weekAgo } });
const rows = res.status && Array.isArray(res.data) ? res.data : [];

// То же для любого адаптера: точное условие в БД, остальное — в коде
const all = await expenses.where({ userId: String(ctx.userId) });
const recent = (all.status && Array.isArray(all.data) ? all.data : []).filter(
    (row) => Number(row.createdAt) > weekAgo,
);
```

- `FileAdapter` сравнивает и тип: запись с `userId: '42'` не найдётся по `{ userId: 42 }`. Храните id одного типа
  (строкой — как `ctx.userId` чат-платформ после `String()`).
- Фильтр в коде годится, пока выборка по точному условию небольшая (записи одного пользователя). Агрегации
  («топ-10 по рефералам») и выборки по всей большой таблице делайте средствами БД через `query()`.
- Поля из `getUniqueKeys()` добавляются к условию только в `update()`/`remove()` и поиске по ключу; в `where()`
  указывайте их сами (например, `platform` для `UsersData`).

```ts
import type { BotController } from 'umbot';
import type { Db } from 'mongodb';

// query даёт доступ к драйверу. Callback возвращает IModelRes:
// без обёртки { status, data } результат запроса не вернётся.
async function loadTopScores(ctx: BotController): Promise<unknown> {
    // ScoreModel — модель из примера выше
    return new ScoreModel(ctx.appContext).query(async (_client, db) => {
        const rows = await (db as Db)
            .collection('Scores')
            .find({})
            .sort({ score: -1 })
            .limit(10)
            .toArray();
        return { status: true, data: rows };
    });
}
```

Если первичный ключ уникален только в паре с другим полем (как `userId` у `UsersData` — в пределах платформы),
переопределите защищённый метод `getUniqueKeys()`: модель добавит эти поля в условие select/update/remove и передаст
их адаптеру в `IQuery.uniqueKeys`.

```ts
import { Model, type IModelState } from 'umbot';

abstract class PlatformModel<TState extends IModelState> extends Model<TState> {
    protected getUniqueKeys(): string[] {
        // userId уникален только внутри платформы: пара попадает в ключ
        return ['platform'];
    }
}
```

### UsersData

Встроенная модель для хранения `userData`. Обычно не используется напрямую — фреймворк работает с ней автоматически
через `ctx.userData`.

### ImageTokens / SoundTokens

Встроенные модели для кэширования токенов загруженных медиа. Управляются фреймворком автоматически через `Preload` и
компоненты `Card`/`Sound`.

## Схема встроенных таблиц БД

Когда вы подключаете `MongoAdapter` или `FileAdapter`, umbot автоматически заводит следующие таблицы (коллекции).
Создавать их вручную не нужно: описание передаётся адаптеру в `ensureSchema()` сразу после подключения.

### Таблица: `UsersData`

Хранит состояние между запросами для каждого пользователя на каждой платформе.

| Поле       | Тип                     | Описание                                                                  |
| ---------- | ----------------------- | ------------------------------------------------------------------------- |
| `userId`   | string \| number        | Ключ разговора (в личке — ID человека), вместе с `platform` — ключ записи |
| `data`     | Record<string, unknown> | Содержимое `ctx.userData` — произвольный JSON                             |
| `meta`     | Record<string, unknown> | Метаданные: когда создан, последний запрос, платформа                     |
| `platform` | string                  | Имя платформы ('telegram', 'alisa', ...)                                  |

Запись определяется парой `userId + platform`: пользователь Telegram 42 и пользователь VK 42 — разные записи
(до 3.1.4 поиск шёл только по `userId`, и такие пользователи делили одну запись). С 3.2 поле `userId`
хранит ключ разговора: в группе или теме это `userId_chatId[_threadId]`, поэтому один человек может иметь
несколько записей. `FileAdapter` хранит строки под ключом `<platform>:<userId>` и сам переносит строки
прежнего формата при первом обращении.

Описание всех встроенных таблиц (поля, ключи, индексы, TTL) экспортируется как
`DB_TABLES_SCHEMA` и после подключения передаётся DB-адаптеру в `ensureSchema()`: `FileAdapter` создаёт файлы сам
и удаляет устаревшие строки TTL-таблиц, `MongoAdapter` создаёт индексы (`{ userId, platform }`, `{ platform, path }`)
и TTL-индекс по `table.ttl` (коллекции MongoDB создаёт при первой записи), SQL-адаптер обязан создать таблицы
(см. [спецификацию внешних адаптеров](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/external-db-adapter-spec)).

### Таблица: `ImageTokens`

Кэш для изображений, которые нужно загрузить в платформу при их отправке.

| Поле         | Тип    | Описание                                             |
| ------------ | ------ | ---------------------------------------------------- |
| `imageToken` | string | Уникальный ID изображения на платформе (primary key) |
| `path`       | string | Локальный путь или CDN URL оригинала                 |
| `platform`   | string | Имя платформы для которой загружено                  |

Повторное использование одного и того же `path` в пределах одной платформы не перезагружает изображение.

### Таблица: `SoundTokens`

Аналог ImageTokens для аудиофайлов.

| Поле         | Тип    | Описание                                       |
| ------------ | ------ | ---------------------------------------------- |
| `soundToken` | string | Уникальный ID звука на платформе (primary key) |
| `path`       | string | Локальный путь или CDN URL оригинала           |
| `platform`   | string | Имя платформы                                  |

### Таблица: `DocumentTokens`

Кэш исходящих документов (`sendDocument`): ключ — sha256 от платформы, токена бота, имени и
содержимого файла (VK добавляет получателя), поэтому повторная отправка того же файла не загружает
его заново.

| Поле        | Тип             | Описание                                                                                     |
| ----------- | --------------- | -------------------------------------------------------------------------------------------- |
| `id`        | string          | Хэш платформы, токена бота, имени и содержимого файла; VK добавляет получателя (primary key) |
| `token`     | string          | Токен вложения платформы (file_id/attachment/token)                                          |
| `expiresAt` | Date/ISO-строка | Момент, после которого токен не используется                                                 |

Запись живёт 30 суток: после этого документ загружается заново.
MongoDB удаляет устаревшие строки TTL-индексом, FileAdapter — при обращении к таблице;
остальные адаптеры получают `ttl` в описании схемы и могут настроить очистку сами.
При инвалидации запись удаляется только при совпадении ключа, токена и прочитанного срока
действия. Если параллельная загрузка успела обновить токен или срок, её запись сохраняется.
Старая запись без срока действия заменяется при следующей успешной загрузке.

Модель `DocumentTokens` не экспортируется: кэш ведётся фреймворком автоматически, а
описание таблицы для DB-адаптеров есть в `DB_TABLES_SCHEMA`.

### Пользовательские таблицы

Если вы создаёте свою модель — наследуйте от `Model`:

```ts
import { Model, type AppContext, type IModelRules, type IModelState } from 'umbot';

interface IMyState extends IModelState {
    id: string | null;
    name: string | null;
    age: number | string | null; // string допускает текстовую метку поля (attributeLabels)
}

const RULES: IModelRules[] = [
    { name: ['name'], type: 'string', max: 200 },
    { name: ['age'], type: 'integer' },
];

class MyTable extends Model<IMyState> {
    constructor(appContext: AppContext) {
        super(appContext);
        this.state = { id: null, name: null, age: null };
    }

    rules() {
        return RULES;
    }

    attributeLabels() {
        return { id: 'ID', name: 'Имя', age: 'Возраст' };
    }

    tableName() {
        return 'my_table';
    }
}
```

> `tableName()`, `rules()` и `attributeLabels()` — публичные абстрактные методы, переопределять
> их нужно без модификатора `protected`. Допустимые типы полей в `rules()`:
> `'text' | 'string' | 'integer' | 'int' | 'date' | 'bool'`. Первичный ключ определяется автоматически по метке `'id'`/
> `'ID'` в `attributeLabels()`.

Чтобы таблица создалась до первого запроса, опишите её в `dbTables` конфигурации: ядро
передаст описание в `ensureSchema()` вместе со встроенными. Иначе адаптер создаст таблицу
при первой записи — если он это умеет.

### Требования к БД-провайдеру

| Провайдер        | Заметки                                                                                                                                                                                  |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **FileAdapter**  | Простой JSON-файл в `./json`. Не потокобезопасен, только для разработки/локальных тестов.                                                                                                |
| **MongoAdapter** | Production-ready. Использует официальный драйвер `mongodb` v7 (Stable API v1), совместим с актуальными версиями MongoDB Server; драйвер ставится отдельно: `npm install mongodb@^7.9.1`. |

Таблицы, коллекции, индексы и недостающие колонки создаются автоматически: сразу после подключения к базе фреймворк
вызывает `ensureSchema()` адаптера, до первого запроса. Само подключение ленивое — первый запрос после запуска или
явный `connect()`. Что применится при изменении схемы, а что требует миграции, — в рецепте
[«Обновление схемы базы данных»](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/recipes#рецепт-25-обновление-схемы-базы-данных).

Если сменить адаптер или вызвать `clearUse()` во время подключения, `bot.connect()` старой
регистрации вернёт `false`. Метод `bot.close()` дожидается закрытия заменённых адаптеров.

## Дополнительные классы

Эти классы нужны не каждому приложению, но без них не обойтись, когда требуется
нестандартное поведение: свой HTTP-клиент, предзагрузка медиа, собственный логгер или
плагин. Они доступны из `umbot`, а `Preload` — из отдельной точки входа `umbot/preload`.

### AppContext

Контекст приложения — хранилище конфигурации, реестров и подключённых модулей. У каждого экземпляра `Bot` свой
контекст (`bot.getAppContext()`), поэтому несколько экземпляров в одном процессе не делят настройки.

Из обработчика контекст доступен как `ctx.appContext`: через него читают конфигурацию,
пишут в лог и подменяют HTTP-клиент для тестов. Менять реестры (`commands`, `platforms`)
напрямую не нужно — для этого есть методы `Bot`.

#### Основные свойства

| Свойство               | Тип                                                                                     | Описание                                                                                                                                                                                            |
| ---------------------- | --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `appConfig`            | `IAppConfig`                                                                            | Текущая конфигурация: все поля заполнены дефолтами, кроме `memorySession`, `turnConcurrency`, `conversationKey` и `diagnostics` — они остаются опциональными                                        |
| `platformParams`       | `IAppParam`                                                                             | Параметры платформы                                                                                                                                                                                 |
| `platforms`            | `Record<TAppType, IPlatformAdapter>`                                                    | Реестр подключенных платформ                                                                                                                                                                        |
| `database`             | `{ adapter?: IDatabaseAdapter, databaseInfo?: IDatabaseInfo, isSendConnect?: boolean }` | Подключенный DB-адаптер и информация о подключении                                                                                                                                                  |
| `command`              | `CommandReg`                                                                            | Реестр команд (основной доступ; ниже — удобные геттеры)                                                                                                                                             |
| `commands`             | `Map<string, ICommandParam>`                                                            | Все зарегистрированные команды (геттер поверх `command`)                                                                                                                                            |
| `steps`                | `Map<string, IStepParam>`                                                               | Все зарегистрированные шаги (геттер поверх `command`)                                                                                                                                               |
| `regexpGroup`          | `Map<string, IGroupData>`                                                               | Группы regex-команд (геттер поверх `command`)                                                                                                                                                       |
| `httpClient`           | `THttpClient`                                                                           | HTTP-клиент (публичное поле, можно переопределить)                                                                                                                                                  |
| `attachmentHttpClient` | `THttpClient \| undefined`                                                              | Транспорт загрузки вложений и документов по URL (публичное поле, можно переопределить); по умолчанию встроенный с проверкой адреса соединения                                                       |
| `lastRequestId`        | `string \| undefined`                                                                   | Идентификатор последнего запроса от middleware `requestId()` — для связывания логов, записанных вне обработки запроса (см. [middleware](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/middleware)) |
| `plugins`              | `TAppPlugin`                                                                            | Реестр плагинов (слоты `i18n`, `nlu`, `regExp` + ваши)                                                                                                                                              |

#### Методы

| Метод                           | Описание                                                                                                                                                 |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `log(...args)`                  | Логирование                                                                                                                                              |
| `logError(msg, meta?)`          | Логирование ошибок                                                                                                                                       |
| `logWarn(msg, meta?, options?)` | Логирование предупреждений. `options.stderr: true` — вне `dev` и без своего логгера дублировать в stderr (для предупреждений, которые нельзя пропустить) |
| `logMetric(name, value, label)` | Логирование метрик                                                                                                                                       |

### Request

HTTP-клиент, которым фреймворк ходит в API платформ. Им же удобно ходить во внешние API из обработчиков: у него
тайм-аут по умолчанию, он не бросает исключений и идёт через `appContext.httpClient` — запросы подменяются в тестах
одним моком (см. [Кастомизация HTTP-слоя](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/http-client)).

```ts
import { Request } from 'umbot';

bot.addCommand('weather', ['погода'], async (_, ctx) => {
    const request = new Request(ctx.appContext);
    request.get = { city: 'moscow' }; // → ?city=moscow
    // send не бросает: status=false и причина в err/httpStatus
    const res = await request.send<{ temp: number }>('https://api.weather.example.com/current');
    ctx.text = res.status && res.data ? `Сейчас ${res.data.temp}°C` : 'Не удалось узнать погоду';
});
```

#### Поля (настройка одного вызова)

| Поле                 | Тип                                                                            | По умолчанию | Описание                                                                                                                                                                                                                                                     |
| -------------------- | ------------------------------------------------------------------------------ | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `url`                | `string \| null`                                                               | `null`       | Адрес; можно передать в `send(url)`                                                                                                                                                                                                                          |
| `get`                | `Record<string, string> \| null`                                               | `null`       | Параметры строки запроса (кодируются)                                                                                                                                                                                                                        |
| `post`               | `Record<string, unknown> \| FormData \| null`                                  | `null`       | Тело: объект уходит JSON (`Content-Type: application/json` подставляется сам), `FormData` — multipart. С телом метод — POST                                                                                                                                  |
| `postInString`       | `string \| null`                                                               | `null`       | Тело готовой строкой (приоритетнее `post`)                                                                                                                                                                                                                   |
| `header`             | `Record<string, string \| readonly string[]> \| string[][] \| Headers \| null` | `null`       | Заголовки (`Authorization` и т.п.): объект (значения — строки или массивы строк), список пар или fetch-совместимый `Headers`; собственный тип вместо DOM-алиаса `HeadersInit`, чтобы `.d.ts` собирались без `lib: ["DOM"]`                                   |
| `customRequest`      | `string \| null`                                                               | `null`       | Свой HTTP-метод: `'PUT'`, `'DELETE'`, …                                                                                                                                                                                                                      |
| `attach`             | `string \| null`                                                               | `null`       | Путь к файлу для multipart-загрузки (или содержимое при `isAttachContent: true`)                                                                                                                                                                             |
| `attachName`         | `string`                                                                       | `'file'`     | Имя поля файла                                                                                                                                                                                                                                               |
| `isAttachContent`    | `boolean`                                                                      | `false`      | `attach` — содержимое файла, а не путь                                                                                                                                                                                                                       |
| `isConvertJson`      | `boolean`                                                                      | `true`       | Разобрать ответ как JSON; `false` — текст (или `ArrayBuffer` при `isBinaryResponse`)                                                                                                                                                                         |
| `isBinaryResponse`   | `boolean`                                                                      | `false`      | Вернуть ответ как `ArrayBuffer` (при `isConvertJson: false`)                                                                                                                                                                                                 |
| `signal`             | `AbortSignal \| null`                                                          | `null`       | Внешняя отмена, действует вместе с таймаутом                                                                                                                                                                                                                 |
| `redirect`           | `'manual' \| 'follow'`                                                         | `'manual'`   | `'follow'` — переходить по `Location`, но только на адреса из `allowRedirectHosts`; при смене origin снимаются `Authorization`/`Cookie`/`Proxy-Authorization`/`Referer`; по умолчанию 3xx считается ошибкой                                                  |
| `allowRedirectHosts` | `readonly string[] \| null`                                                    | `null`       | Точные `hostname` (порт протокола по умолчанию) или `host:port` для `redirect: 'follow'`; без непустого списка follow отклоняется до запроса                                                                                                                 |
| `maxTimeQuery`       | `number \| null`                                                               | `2000`       | Таймаут, мс; `0`, `null` и `Infinity` отключают таймаут, отрицательное и `NaN` дают 2000, положительная дробь округляется вниз до целого ≥ 1, значение больше 2^31−1 мс ограничивается этим пределом. **Сохраняется** между вызовами — это настройка клиента |

Все поля, кроме `maxTimeQuery` и `url`, сбрасываются после `send()`: один экземпляр можно
переиспользовать последовательно, настройки одного запроса не попадут в следующий. Параллельные
вызовы на одном экземпляре не поддерживаются — создавайте отдельный `Request`. `url` сохраняется до
следующего `send(url)`; если вызвать `send()` без аргумента, запрос уйдёт на предыдущий адрес.
Редиректы по умолчанию не выполняются (`redirect: 'manual'`): секреты в заголовках
и URL не покидают доверенный хост. `follow` — только явный allowlist, без понижения `https → http` и с лимитом
3 перехода; при смене origin `Authorization`, `Cookie`, `Proxy-Authorization` и `Referer` снимаются. 303 (кроме HEAD)
и 301/302 с POST становятся GET без тела и заголовков тела, 307/308 сохраняют метод и тело.

#### Методы

| Метод                                          | Возвращает                  | Описание                                                                                                                           |
| ---------------------------------------------- | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `addAttachFile(formData, filePath, fileName?)` | `Promise<void>`             | Добавляет файл в готовую `FormData`; при ошибке чтения пишет лог и не добавляет файл                                               |
| `send<T>(url?)`                                | `Promise<IRequestSend<T>>`  | Выполняет запрос. Не бросает: `{ status: true, data }` или `{ status: false, data: null, err, httpStatus?, errorBody?, headers? }` |
| `getError()`                                   | `Error \| string \| null`   | Ошибка последнего запроса                                                                                                          |
| `getAttachFile(filePath, name?)`               | `Promise<FormData \| null>` | `FormData` с файлом — для `post`. При ошибке чтения файла или исключении возвращается `null`                                       |

`httpStatus`, `errorBody` (до 1000 символов) и `headers` (имена в нижнем регистре) есть, только если сервер ответил
не 2xx: по ним отличают 429 от 400 и читают `Retry-After`, который Slack и некоторые API отдают только заголовком.
`platformErrorFromRequest` использует `Retry-After` (секунды или HTTP-дата) и заполняет `retryAfterMs`.
При тайм-ауте и сетевой ошибке этих полей нет.
Подробнее — [Кастомизация HTTP-слоя](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/http-client#результат-запроса-при-ошибке).

> По умолчанию `maxTimeQuery` равен 2000 мс. Настройте его по бюджету операции, учитывая
> время обработки команды, доставку ответа и дедлайн выбранной платформы.

### Загрузка вложений и редиректы

Входящие файлы скачиваются с чужих серверов, и их адрес приходит от платформы или
пользователя. Поэтому загрузка идёт через отдельный транспорт с проверкой адреса: приватные
подсети закрыты, редиректы ограничены явным списком.

`IAttachment.download(options?: IAttachmentDownloadOptions): Promise<Buffer | null>`
принимает `maxBytes`, `timeoutMs`, `allowRedirectHosts?: readonly string[]` и
`allowPrivateHosts?: boolean`. Встроенный транспорт проверяет IP назначения при каждом
новом соединении, включая разрешённые редиректы. `allowPrivateHosts: true` отключает
эту защиту для доверенного внутреннего файлового сервиса. Экспортируемый
`downloadAttachmentFile(appContext, url, options?, requestInit?)` использует ту же политику:
исходный host:port по умолчанию, явный список целей CDN, не более трёх переходов, общий
тайм-аут, без понижения HTTPS. Telegram-файлы и URL исходящих документов не следуют
редиректам. [Полный контракт](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/http-client#редиректы-при-загрузке-вложений).

### Preload

Предзагрузка медиаресурсов на серверы платформ. Нужна голосовым навыкам: платформа ждёт
ответ 4,5–7 секунд (Алиса — 4,5 с, Маруся — 5 с, SmartApp — 7 с), а загрузка изображения или
звука занимает больше. `Preload`
загружает файлы заранее и сохраняет токены в БД, поэтому в ответе используется готовый
идентификатор.

```ts
import { Preload } from 'umbot/preload';
import { T_ALISA, T_TELEGRAM } from 'umbot/plugins';

const preload = new Preload(bot.getAppContext());

// Загрузка изображений (для Алисы нужен skill_id навыка)
await Promise.all(preload.loadImages(['./img.jpg'], [T_ALISA], { alisaSkillId: 'ваш-skill-id' }));

// Загрузка звуков
await Promise.all(preload.loadSounds(['./sound.mp3'], [T_ALISA], { alisaSkillId: 'ваш-skill-id' }));

// Telegram требует ID получателя
await Promise.all(preload.loadImages(['./img.jpg'], [T_TELEGRAM], { telegramUseId: 123 }));
```

> Загрузка выполняется только для платформ, у которых задан токен (`appConfig.tokens` или переменные окружения). Без
> настроенных токенов методы вернут пустой массив (без промисов) и загрузка молча не выполнится. Для неподдерживаемых
> платформ (Viber, SmartApp) промисы в массив не попадают вовсе.
>
> `options` у всех четырёх методов: `alisaSkillId` — id навыка (API ресурсов Алисы адресуется по навыку, а вне
> запроса взять его неоткуда; без него Алиса пропускается и при загрузке, и при удалении); `telegramUseId` —
> пользователь, которому Telegram отправит файл, чтобы получить его `file_id`.

`loadSounds` поддерживает аудио MAX. В Telegram отправка файла получателю `telegramUseId` нужна только при отсутствии токена в кэше. `removeImages` и `removeSounds` возвращают по промису на операцию. Значение `false` означает отказ API или ошибку удаления из кэша. При отказе API токен остаётся в базе. Отсутствие записи считается успехом.

#### Как работает кэш

1. При вызове `loadImages()` фреймворк проверяет, есть ли уже токен для этого файла в БД (`ImageTokens` модель).
2. Если токен есть — используется кэшированное значение (загрузка не происходит).
3. Если токена нет — файл загружается на сервер платформы, полученный токен сохраняется в БД.
4. При следующем обращении к тому же файлу токен берётся из БД — без задержки на upload.

#### Когда использовать

- **Всегда**, если у вас в навыке есть изображения или звуки.
- Особенно критично для голосовых платформ: они ждут ответ 4,5–7 секунд, внутренний порог ошибки umbot — 3,9 секунды, предупреждение — после 2,5 секунды.

#### Методы Preload

| Метод          | Параметры                                               | Возвращаемое значение       | Описание                                                                                               |
| -------------- | ------------------------------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------ |
| `loadImages`   | `paths: string[]`, `platforms?: TAppType[]`, `options?` | `Promise<string \| null>[]` | Загрузить изображения (разрешается токеном изображения или `null` при ошибке)                          |
| `loadSounds`   | `paths: string[]`, `platforms?: TAppType[]`, `options?` | `Promise<string \| null>[]` | Загрузить звуки (разрешается токеном звука или `null` при ошибке)                                      |
| `removeImages` | `paths: string[]`, `platforms?: TAppType[]`, `options?` | `Promise<boolean>[]`        | Удалить изображения (реализация — только Алиса и Маруся; для остальных платформ промиса в массиве нет) |
| `removeSounds` | `paths: string[]`, `platforms?: TAppType[]`, `options?` | `Promise<boolean>[]`        | Удалить звуки (реализация — только Алиса и Маруся; для остальных платформ промиса в массиве нет)       |

Результат `loadImages`/`loadSounds` — токен загруженного медиа или `null`, если загрузка не удалась: проверяйте
успех по `!== null`.

### ILogger

Синхронное исключение в методе логгера изолировано от обработки запроса. Для метрики `EMetric.GET_INTENT` метка `intent` содержит имя интента.

Интерфейс кастомного логгера. Все методы опциональны: реализуйте только те, которые нужны.
Свой логгер подключают, чтобы отправлять записи во внешнюю систему (Loki, Sentry, облачный
логгинг) и не менять код приложения. Секреты маскируются по умолчанию, включая вложенные
метаданные; отключить маскирование можно только явным `maskSecrets: false`.

```ts
interface ILogger {
    log?(...args: unknown[]): void;

    error?(message: string, meta?: Record<string, unknown>): void;

    warn?(message: string, meta?: Record<string, unknown>): void;

    metric?(name: string, value: unknown, labels?: Record<string, unknown>): void;

    maskSecrets?: boolean; // По умолчанию true: маскировка секретов включена всегда, отключается только явным maskSecrets: false
}
```

### IPlugin / IPluginFn

Интерфейсы для расширений фреймворка. Плагин подключается через `bot.use()` и получает
`AppContext` и `Bot`: в `init` он регистрирует платформы, команды или middleware, а в
`destroy` освобождает ресурсы при `bot.close()`.

```ts
// Класс-плагин
interface IPlugin {
    init: (appContext: AppContext, bot: Bot) => void;
    destroy: (bot: Bot) => void | Promise<void>;
}

// Функция-плагин (рекомендуется)
interface IPluginFn {
    (appContext: AppContext, bot: Bot): void | ((bot: Bot) => void | Promise<void>);

    isPlugin: boolean; // ОБЯЗАТЕЛЬНО: myPlugin.isPlugin = true;
}
```

> Вместо ручного присваивания `myPlugin.isPlugin = true` используйте хелпер `createPlugin()` — он
> выставляет флаг автоматически, и забыть его невозможно:
>
> ```ts
> import { createPlugin } from 'umbot';
>
> const myPlugin = createPlugin((appContext, bot) => {
>     // логика инициализации
>     return async () => {
>         // логика очистки при уничтожении; может быть асинхронной —
>         // bot.close() дожидается промиса, как и асинхронного destroy()
>     };
> });
> bot.use(myPlugin);
> ```

### SoundConstants

Константы стандартных звуков и эффектов. Значение каждой — строковый ключ, который
подставляется в `ctx.text`.

| Группа                        | Константы                                                                                                                                                                                                                                        |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Игровые                       | `S_AUDIO_GAME_WIN`, `S_AUDIO_GAME_LOSS`, `S_AUDIO_GAME_8_BIT_COIN`, `S_AUDIO_GAME_BOOT`, `S_AUDIO_GAME_PING`, `S_AUDIO_GAME_8_BIT_FLYBY`, `S_AUDIO_GAME_8_BIT_MACHINE_GUN`, `S_AUDIO_GAME_8_BIT_PHONE`, `S_AUDIO_GAME_POWERUP`                   |
| Природа                       | `S_AUDIO_NATURE_WIND`, `S_AUDIO_NATURE_THUNDER`, `S_AUDIO_NATURE_JUNGLE`, `S_AUDIO_NATURE_RAIN`, `S_AUDIO_NATURE_FOREST`, `S_AUDIO_NATURE_SEA`, `S_AUDIO_NATURE_FIRE`, `S_AUDIO_NATURE_STREAM`, `S_AUDIO_NATURE_ANIMALS`, `S_AUDIO_NATURE_HUMAN` |
| Предметы и музыка             | `S_AUDIO_THING_CHAINSAW`, `S_AUDIO_MUSIC`                                                                                                                                                                                                        |
| Эффекты голоса (только Алиса) | `S_EFFECT_BEHIND_THE_WALL`, `S_EFFECT_HAMSTER`, `S_EFFECT_MEGAPHONE`, `S_EFFECT_PITCH_DOWN`, `S_EFFECT_PSYCHODELIC`, `S_EFFECT_PULSE`, `S_EFFECT_TRAIN_ANNOUNCE`, `S_EFFECT_END`                                                                 |

Часть `8_BIT` входит в имя константы — не теряйте её. Исходный список — в
`src/components/sound/constants.ts`.

### Text

Утилита для работы со строками.

| Метод                 | Параметры                                                                                                                                             | Возвращаемое значение | Описание                                                                   |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- | -------------------------------------------------------------------------- |
| `Text.resize`         | `text: string \| null`, `size?: number`, `isEllipsis?: boolean`                                                                                       | `string`              | Обрезка строки по длине                                                    |
| `Text.getText`        | `str?: string \| string[]`                                                                                                                            | `string`              | Выбор случайного элемента из массива                                       |
| `Text.isSayText`      | `find: string \| RegExp \| (string \| RegExp)[]`, `text: string`, `isPattern?: boolean`, `useDirectRegExp?: boolean`, `customReg?: RegExpConstructor` | `boolean`             | Проверка совпадения слота с текстом                                        |
| `Text.isUrl`          | `link: string`                                                                                                                                        | `boolean`             | Проверка HTTP/HTTPS-ссылки; схема сравнивается без учёта регистра          |
| `Text.isSayTrue`      | `text: string`                                                                                                                                        | `boolean`             | Ответ пользователя «да»                                                    |
| `Text.isSayFalse`     | `text: string`                                                                                                                                        | `boolean`             | Ответ пользователя «нет»                                                   |
| `Text.getMatchRegExp` | `slot: string \| RegExp`, `useDirectRegExp?: boolean`, `customReg?: RegExpConstructor`                                                                | `RegExp \| null`      | Компилирует слот с кэшем — для `ctx.match` и собственных проверок          |
| `Text.clearCache`     | —                                                                                                                                                     | `void`                | Очищает кэш строковых шаблонов регулярных выражений                        |
| `Text.textReplace`    | `key: string`, `value: string \| string[]`, `text: string`                                                                                            | `string`              | Замена ключа на значение (или случайный элемент массива)                   |
| `Text.getEnding`      | `num: number`, `titles: readonly string[]`, `index?: number \| null`                                                                                  | `string \| null`      | Окончание слова по числу                                                   |
| `Text.textSimilarity` | `origText: string`, `compareText: string \| string[]`, `threshold?: number`                                                                           | `ITextSimilarity`     | Сначала точное совпадение без учёта регистра, затем самое похожее значение |

## Диагностика

Обычные логи показывают, что приложение упало, но не отвечают, на какой стадии запроса и
с какими идентификаторами это случилось. Диагностика собирает события по стадиям и отдаёт их
подписчику: разбор запроса, поиск, выбор команды, ответ, сохранение. Она включается явно:
пока опция выключена, накладных расходов нет.

`IAppConfig.diagnostics: IDiagnosticsConfig` (по умолчанию выключена) задаёт состав и лимиты.
Методы `Bot.onDiagnostic(handler)`, `Bot.onError(handler)`, `Bot.onSlowRequest(handler)`
возвращают отписку; обработчик возвращает `void` или `Promise<void>`. Подписка не включает
сбор автоматически.

```ts
bot.setAppConfig({ diagnostics: { enabled: true } });

// Сообщает о медленных запросах: стадия и команда — в trace, время — в totalMs
const off = bot.onSlowRequest((report) => {
    console.log(report.totalMs, report.trace.commandName);
});
```

`BotController.diagnostics: IRequestDiagnostics | null` — безопасный снимок;
`traceId: string | null` — ленивый ID. Снимок содержит `toLogMeta()` и
`reportError(stage, error)`. Типы событий и полный
контракт — [Диагностика](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/diagnostics).

## Метрики

Фреймворк собирает метрики времени выполнения ключевых операций. Они нужны, чтобы увидеть
деградацию до жалоб пользователей: время поиска команды, выполнения `action()`, запросов к
БД и очереди разговора. Для включения реализуйте метод `metric()` в логгере.
Значения длительностей — миллисекунды; счётчики передают `1`. Готовый экспорт в Prometheus —
[рецепт 22](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/recipes#рецепт-22-экспорт-метрик-в-prometheus).

| Метрика                             | Константа                     | Значение                                                                         | Labels                                                      |
| ----------------------------------- | ----------------------------- | -------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Время запроса                       | `EMetric.REQUEST`             | Длительность HTTP-запроса к API платформы                                        | `url`, `method`, `status`                                   |
| Начало webhook                      | `EMetric.START_WEBHOOK`       | Метка времени начала обработки (`Date.now`)                                      | —                                                           |
| Время webhook                       | `EMetric.END_WEBHOOK`         | Полное время обработки вебхука                                                   | `appType`, `success`                                        |
| Поиск интента                       | `EMetric.GET_INTENT`          | Длительность поиска интента                                                      | `intent`, `status` (при находке)                            |
| Поиск команды                       | `EMetric.GET_COMMAND`         | Длительность поиска команды                                                      | `commandName`, `status`                                     |
| Выполнение action                   | `EMetric.ACTION`              | Длительность `action()` контроллера                                              | `commandName`, `platform`, `isCommand`                      |
| Middleware                          | `EMetric.MIDDLEWARE`          | Длительность цепочки middleware                                                  | `platform`                                                  |
| Очередь: ожидание                   | `EMetric.QUEUE_WAIT`          | Сколько запрос ждал слота очереди разговора (`turnConcurrency`)                  | `platform`                                                  |
| Очередь: отказ                      | `EMetric.QUEUE_DROPPED`       | Счётчик необработанных запросов (`drop`, переполнение `serial`, отмена `latest`) | `platform`, `reason`                                        |
| Вебхук: ранний ack                  | `EMetric.WEBHOOK_ACK_EARLY`   | Счётчик подтверждений до завершения обработки (`ackEarly`)                       | `appType`                                                   |
| Вебхук: ack не отправлен            | `EMetric.WEBHOOK_ACK_BLOCKED` | Счётчик: дедлайн прошёл или `ackEarly` не разрешён                               | `appType`                                                   |
| Batch: сбой события                 | `EMetric.TURN_BATCH_FAILED`   | Счётчик необработанных событий batch-конверта (временная ошибка)                 | `appType`                                                   |
| Запрос к БД (SELECT)                | `EMetric.DB_SELECT`           | Длительность SELECT                                                              | `tableName`                                                 |
| Запрос к БД (INSERT)                | `EMetric.DB_INSERT`           | Длительность INSERT                                                              | `tableName`                                                 |
| Запрос к БД (UPDATE)                | `EMetric.DB_UPDATE`           | Длительность UPDATE                                                              | `tableName`                                                 |
| Запрос к БД (REMOVE)                | `EMetric.DB_REMOVE`           | Длительность DELETE                                                              | `tableName`                                                 |
| Диагностика: полное время           | `EMetric.REQUEST_TOTAL`       | Длительность в мс                                                                | `platform`, `stage`, `outcome`, `commandName`, `intentName` |
| Диагностика: медленный запрос       | `EMetric.REQUEST_SLOW`        | Счётчик                                                                          | `platform`, `stage`, `outcome`, `commandName`, `intentName` |
| Диагностика: пустой ответ           | `EMetric.RESPONSE_EMPTY`      | Счётчик                                                                          | `platform`, `stage`, `outcome`, `commandName`, `intentName` |
| Диагностика: отказ отправки         | `EMetric.OUTBOUND_FAILED`     | Счётчик                                                                          | `platform`, `stage`, `outcome`, `commandName`, `intentName` |
| Диагностика: ошибки                 | `EMetric.ERROR_TOTAL`         | Счётчик                                                                          | `event`                                                     |
| Диагностика: строки отброшены       | `EMetric.EVENTS_DROPPED`      | Счётчик                                                                          | `event`                                                     |
| Диагностика: вызовы хуков отброшены | `EMetric.HOOK_DROPPED`        | Счётчик                                                                          | `event`                                                     |

Labels с пользовательскими данными (`url`, `intent`, `commandName`) — данные запроса: экранируйте их при выводе
и учитывайте рост кардинальности, если метрики уходят в долгосрочное хранилище.

Пример подключения:

```ts
bot.setLogger({
    metric: (name: string, value: unknown, meta?: Record<string, unknown>) => {
        // Здесь можно отправить метрику в StatsD, Prometheus или облачный сервис
        console.log(`[METRIC] ${name}: ${value}`, meta);
    },
});
```

Пример вывода:

```text
[METRIC] umbot_get-command_duration_ms: 0.45 { commandName: 'weather', status: true }
[METRIC] umbot_action_duration_ms: 12.3 { commandName: 'weather', platform: 'telegram', isCommand: true }
```

## Точки входа и импорты

`umbot` предоставляет корневой экспорт, а также отдельные пути импорта для специфичных задач.
Импорт из корня подходит для прикладного кода; отдельные точки входа нужны, чтобы не тянуть
в бандл лишние адаптеры и не смешивать слои.

```ts
// Главный модуль — основная часть API
import {
    Bot,
    BotController,
    BaseBotController,
    AppContext,
    BotPlatformError,
    BotUnsupportedError,
    WELCOME_INTENT_NAME,
    HELP_INTENT_NAME,
    FALLBACK_COMMAND,
    defineCommand,
    IUserData,
    IPlatformData,
    IUserEvent,
    TStatus,
    IAppConfig,
    IAppParam,
    IAppIntent,
    IAppDB,
    ITokenPlatform,
    ILogger,
    TAppType,
    TAppMode,
    EMetric,
    Buttons,
    Card,
    Sound,
    Nlu,
    Navigation,
    SoundConstants,
    getButton,
    getLinkButton,
    initButton,
    IButton,
    IButtonType,
    IButtonOptions,
    TButton,
    IImageType,
    IImageParams,
    getImage,
    ISound,
    IEffect,
    INlu,
    INluFIO,
    INluGeo,
    INluDateTime,
    INluThisUser,
    INluIntents,
    INluResult,
    Model,
    UsersData,
    ImageTokens,
    SoundTokens,
    IModelRes,
    IQuery,
    IQueryData,
    IModelRules,
    IPlugin,
    IPluginFn,
    createPlugin,
    Text,
    getRegExp,
    isRegex,
    rand,
    keysCount,
    httpBuildQuery,
    isPromise,
    fread,
    fwrite,
    isFile,
    saveData,
    ICommandParam,
    IStepParam,
    TSlots,
    TCommandResolver,
    TBotControllerClass,
    MiddlewareFn,
    MiddlewareNext,
    ISendMessage,
    ISendButton,
    IBroadcastOptions,
    IBroadcastResult,
    IButtonAction,
    IMenu,
    IMenuOptions,
    IMenuScreen,
    IMenuButton,
    IDbTableSchema,
    ITurnHooks,
    ITurnHookContextBase,
    IBeforeTurnContext,
    IAfterHandlerContext,
    IAfterResponseContext,
    IAfterSaveContext,
    TTurnHookContext,
    TTurnStage,
    TTurnOutcome,
    INluProviderContext,
    Request,
    IRequestSend,
    StreamingReply,
    IStreamingReplyOptions,
} from 'umbot';

// Платформы и БД-адаптеры
import {
    fullPlatforms,
    voicePlatforms,
    botPlatforms,
    adapters,
    AlisaAdapter,
    TelegramAdapter,
    VkAdapter,
    ViberAdapter,
    MaxAdapter,
    MarusiaAdapter,
    SmartAppAdapter,
    FileAdapter,
    MongoAdapter,
    BaseDbAdapter,
    BasePlatformAdapter,
    TContent,
    IAdapterOptions,
    T_ALISA,
    T_MARUSIA,
    T_SMART_APP,
    T_TELEGRAM,
    T_VK,
    T_VIBER,
    T_MAX_APP,
    AlisaConstants,
    MarusiaConstants,
    SmartAppConstants,
    YandexRequest,
    YandexImageRequest,
    YandexSoundRequest,
    YandexSpeechKit,
    TelegramRequest,
    VkRequest,
    ViberRequest,
    MaxRequest,
    MarusiaRequest,
} from 'umbot/plugins';

// Middleware
import {
    rateLimiter,
    destroyRateLimiter,
    RateLimitQueueOverflowError,
    authGuard,
    permissionGuard,
    commandPermissionGuard,
    permissionMap,
    requestId,
    maintenance,
    ipFilter,
} from 'umbot/middleware';

// Дополнительные плагины — история сообщений и LLM-коннектор (opt-in)
import {
    createMessageHistory,
    MemoryMessageHistoryStore,
    DbMessageHistoryStore,
    MESSAGE_HISTORY_TABLE,
    createLlmConnector,
    LlmError,
} from 'umbot/extPlugins';
import type {
    IMessageHistory,
    IMessageHistoryOptions,
    IMessageHistoryStore,
    IHistoryScope,
    IHistoryMessage,
    IHistoryPage,
    IHistoryListOptions,
    IHistoryAppend,
    IHistoryPatch,
    IHistoryTrimPolicy,
    IHistoryRecordOptions,
    THistoryRole,
    THistoryTarget,
    IMemoryMessageHistoryStoreOptions,
    IDbMessageHistoryStoreOptions,
    ILlmConnector,
    ILlmConnectorOptions,
    ILlmBudgetOptions,
    ILlmProvider,
    ILlmRequest,
    ILlmResponse,
    ILlmMessage,
    ILlmTool,
    ILlmToolDefinition,
    ILlmCompleteOptions,
    ILlmRetryOptions,
    TLlmRole,
    TLlmErrorKind,
} from 'umbot/extPlugins';

// Утилиты (Text доступен и из 'umbot')
import { loadEnvFile } from 'umbot/utils';

// Готовые правила валидации ввода для форм
import { validators } from 'umbot/validate';
import type { TValidateRule, IMinMaxOptions, IDateOptions } from 'umbot/validate';

// Локальное тестирование
import { BotTest, replayConversation, type IBotTestParams } from 'umbot/test';
import type { IReplayStep, IReplayResult, IReplayOptions } from 'umbot/test';

// Предзагрузка медиа
import { Preload, IOptions as IPreloadOptions } from 'umbot/preload';

// Утилита упрощённого запуска
import { run, IConfig, TMode } from 'umbot/build';
```

`umbot/utils` (кроме `Text` и `loadEnvFile`) экспортирует файловые и строковые хелперы:
`fread`, `freadSync`, `fwrite`, `fwriteSync`, `unlink`, `unlinkSync`, `getFileInfo`,
`getFileInfoSync`, `isFile`, `isFileSync`, `mkdir`, `mkdirSync`, `isDir`, `isDirSync`, `saveData`,
`saveDataSync`, `safeStringify`, `stripTags`, `similarText`, `rand`, `keysCount`, `httpBuildQuery`,
`getRegExp`, `getRegExpOrSelf`, `isRegex`, `isPromise` и флаг подключённого re2 `__$usedRe2`.
`isFile`/`isFileSync` проверяют существование обычного файла по любому пути (без ограничений на
расширение; символическая ссылка на файл считается файлом), `safeStringify` всегда возвращает
строку.

### Дополнительные плагины (`umbot/extPlugins`)

История сообщений и LLM-коннектор подключаются явно через `bot.use(...)`; руководства — в
[message-history.md](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/message-history) и
[llm.md](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/llm). Опции LLM-коннектора
`ILlmConnectorOptions`: `preLlmGuard` — гейт до вызова модели, `toolsAllow` — список или функция
разрешённых инструментов, `budget` (`ILlmBudgetOptions`: `maxTokensPerTurn`,
`maxTokensPerConversation`) — лимиты токенов за `reply` и на разговор. Все три — opt-in и
действуют только в `reply()`; `complete()` их не использует.

### Утилиты адаптеров платформ (`umbot/plugins`)

Хелперы для тех, кто пишет собственный адаптер платформы или свой API-клиент. Подробности
применения — в документе `adapter/platformAdapter.md`.

```text
getErrorMsg(error: Error | string, path: string, url: string | null): string
getErrorToken(platform: string, methodName: string): string
makePlatformApi(controller: BotController): TApiFacade | null
```

Остальные хелперы адаптеров собраны в пространстве имён `pUtils` (`import { pUtils } from 'umbot/plugins'`):
работа с медиа-токенами (`getImageToken`, `getSoundToken`), разбор входящих запросов
(`tryParse`, `normalizeActionPayload`, `getPlatformRequestData`, `setThisUserToNlu`,
`telegramMessageEvent`, `viberMessageEvent`), сборка ответа (`getChatText`, `getSpeechText`,
`getCorrectButtons`, `serializePlatformPayload`) и кодирование сегмента URL-пути
(`encodePathSegment`).

Для разметки Telegram из `umbot/plugins` экспортируются `escapeHtml()` и `escapeMarkdownV2()` —
экранируют пользовательский ввод для режимов HTML и MarkdownV2.

### Replay webhook-сценариев

`replayConversation(bot: Bot, steps: readonly IReplayStep[], options: IReplayOptions): Promise<IReplayResult[]>`
из `umbot/test` воспроизводит последовательность нативных webhook-событий. `IReplayStep` задаёт `name`, `body`,
опциональные `headers`, `clientIp`, `request` (метод и URL ingress). `IReplayOptions` требует HTTP-клиент-заглушку
`httpClient` и допускает `beforeStep(step, index)` / `afterStep(result, index)` для часов и assertions.
`IReplayResult` содержит `name`, `response` (`IWebhookEventResult`) и `outgoing` (`IBotTestOutgoingRequest[]`).
Метод не закрывает Bot и восстанавливает клиент при любом исходе. Примеры и границы перехвата —
в [Тестировании](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/testing#replay-нескольких-акторов-и-чатов).

`BotTest.simulate(query, { captureOutgoing: true, httpClient? })` принимает такой же клиент-заглушку
для ответа на перехваченные вызовы; без него используется универсальный успешный ответ.

### Временные файлы SpeechKit

Встроенные адаптеры Telegram, VK и MAX удаляют временный файл после попытки отправки.
При прямом вызове `YandexSpeechKit.getTts()` вызывающий владеет возвращённым файлом и удаляет
его после использования. Если синтез или запись файла завершились ошибкой, метод возвращает `null`.

## Транспортный контракт

| Поверхность                                                             | Назначение                                                                      |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `IAppConfig.webhookAckTimeout?: number`                                 | Верхний срок раннего HTTP ack, мс; 0 отключает конфигурационный предел          |
| `IAppConfig.shutdownTimeoutMs?: number`                                 | Предел graceful shutdown по SIGTERM/SIGINT, мс (по умолчанию 10000)             |
| `IPlatformAdapter.handleIngress?`                                       | Исходные байты/GET/form/challenge; `IIngressRequest` → `IIngressResult \| null` |
| `splitDelivery?` / `ISplitDeliveryResult`                               | Последовательная обработка событий и ack конверта                               |
| `getAckDeadline?` / `IAckEarly`                                         | Протокольный срок и разрешение раннего ack конкретного запроса                  |
| `getRetryResponse?` / `IWebhookRefusal`                                 | Явная политика HTTP-отказа при частичной ошибке batch                           |
| `IBotResponse.headers` / `IIngressAck`                                  | HTTP-заголовки и ответ ingress                                                  |
| `EMetric.WEBHOOK_ACK_EARLY`, `WEBHOOK_ACK_BLOCKED`, `TURN_BATCH_FAILED` | Отправленный/просроченный ack и ошибка события batch                            |

Типы доступны из `umbot`, хелперы подписи/форм — через `pUtils` из `umbot/plugins`.
Семантика и
ограничения — [контракт адаптера](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/platformAdapter#http-ingress).
`close()` дожидается всех принятых операций; новые внешние операции отклоняются.

## Примеры использования

- Чтобы создать команду и получить локальный ответ, начните с
  [быстрого старта](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/getting-started).
- Чтобы выбрать между обработчиками команд и классом контроллера, откройте
  [руководство](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/GUIDE#два-способа-написать-логику).
  В нём также показано [хранение состояния](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/GUIDE#состояние-разговора).
- Чтобы собрать ответ из текста, кнопок, карточек и звуков, воспользуйтесь
  [примерами кнопок](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/GUIDE#кнопки-и-действия) и
  [примерами карточек и звука](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/GUIDE#карточки-изображения-и-звук).
- Чтобы запросить привязку аккаунта в Алисе или оценку в SmartApp, используйте инструкции в
  [интеграции с Алисой](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/platform-integration#алиса)
  и [интеграции со SmartApp](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/platform-integration#сбер-smartapp).
