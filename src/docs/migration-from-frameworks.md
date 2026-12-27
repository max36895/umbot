# Переход с других фреймворков на umbot

Готовый бот на Telegraf, grammY, vk-io или yandex-dialogs-sdk не нужно переписывать сразу
целиком: команды, тексты и кнопки переносятся по таблицам соответствий, а состояние и запуск
проверяются отдельно. Этот гайд показывает, где искать привычные понятия, что уже есть в
`umbot` и чего он сознательно не покрывает.

umbot — не замена Telegram-боту на одном мессенджере. Его смысл — один обработчик для Алисы,
Маруси, SmartApp, Telegram, VK, MAX и Viber: ответ собирается в контроллере, а адаптер
переводит его в формат платформы. Поэтому часть привычных методов фреймворка заменяется
универсальными полями контроллера, а платформенные детали ищутся в адаптере. Подробно
устройство запроса — в [GUIDE](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/GUIDE#как-проходит-запрос),
контракты платформ — в
[подключении платформ](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/platform-integration).

## Что общего у всех фреймворков

| Понятие             | В фреймворках                                                   | В umbot                                                                                                                                                                    |
| ------------------- | --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Обработчик запроса  | `bot.command` / `bot.on` / `updates.on` / `alice.command`       | `bot.addCommand()` (команды и слоты), `bot.addAction()` / `defineAction()` (кнопки с payload), `bot.addEvent()` (события), шаги и формы                                    |
| Middleware          | `bot.use((ctx, next) => ...)`                                   | `bot.use(async (ctx, next) => ...)`, где `ctx` — `BotController`; плюс `bot.beforeCommand()`                                                                               |
| Сценарий из шагов   | Scenes / WizardScene / conversations plugin / `Scene` + `Stage` | `bot.addStep()`, `ctx.thisIntentName`, `bot.addForm()` / `bot.startForm()`, `bot.defineMenu()`                                                                             |
| Состояние диалога   | Session middleware и свой store                                 | `ctx.userData` встроен: платформенный state, DB-адаптер или сессия в памяти; ключ разговора — пользователь + чат                                                           |
| Входящие данные     | Свойство `ctx.message`, `ctx.update`, payload платформы         | Универсальные поля `ctx.userCommand`, `originalUserCommand`, `userId`, `chatId`, `threadId`, `payload`, `eventType`; исходный запрос — `ctx.requestObject` (только чтение) |
| Приём обновлений    | Polling по умолчанию, webhook отдельной обвязкой                | `bot.startPolling()` для локальной проверки и `bot.webhookHandle()` / `bot.webhookEvent()` для вебхука; встроенный HTTP-сервер — `bot.start()`                             |
| Кнопки и клавиатуры | Markup / Keyboard / `Keyboard.builder()`                        | `ctx.buttons.addBtn()` / `addLink()` / `row()`, действия через `defineAction()`, меню через `defineMenu()`                                                                 |
| Медиа               | `replyWithPhoto`, UploadManager, ответ методами API             | Карточки `ctx.card` (картинка, галерея, кнопка), `sendDocument()`, `controller.api` для отправки фото/документа, входящие вложения через `getAttachments()`                |
| Тесты без сети      | Заглушки контекста, `bot.handleUpdate`, плагины тестирования    | `BotTest.simulate()` / `run()`, `replayConversation()`, conformance kit — из `umbot/test`                                                                                  |

Ключевая разница в том, что фреймворки обычно строят ответ вызовом `ctx.reply(...)`, а в umbot
обработчик заполняет контроллер (`ctx.text`, `ctx.tts`, `ctx.buttons`, `ctx.card`) и адаптер сам
отправляет его платформе. Благодаря этому обработчик не знает, откуда пришёл запрос. Там, где
нужен платформенный вызов (inline-режим Telegram, загрузка файла, скрытый ответ), используется
`controller.api` или API-клиент платформы — подробности ниже.

## Telegraf

Официальная документация: [telegraf.js.org](https://telegraf.js.org/), репозиторий —
[telegraf/telegraf](https://github.com/telegraf/telegraf).

| Задача          | Telegraf                                                       | umbot                                                                                                                      |
| --------------- | -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Команда         | `bot.command('order', handler)`                                | `bot.addCommand('order', ['order', 'заказать'], handler)`                                                                  |
| Текст и фильтры | `bot.hears('Латте', ...)`, `bot.on(message('text'), ...)`      | `addCommand` со слотами или `addEvent('message')` и разбор текста; `addAction()` / `defineAction()` — для кнопок с payload |
| Middleware      | `bot.use((ctx, next) => ...)`, `Composer`                      | `bot.use(async (ctx, next) => ...)`; `beforeCommand()` для проверок перед командой                                         |
| Сценарий        | `Scenes.WizardScene`, `Stage` + `session()`                    | `addStep()`, `addForm()` / `startForm()`, `defineMenu()`                                                                   |
| Сессия          | `session()` и `SessionStore`                                   | `ctx.userData` (DB-адаптер, `MemorySessionStorage` или платформенный state)                                                |
| Update types    | `ctx.message`, `ctx.callbackQuery`, `ctx.channelPost`, фильтры | `ctx.eventType`, `ctx.payload`, `ctx.requestObject`; событийные обработчики `addEvent()`                                   |
| Webhook         | `bot.launch({ webhook: ... })`, `createWebhook()`              | `bot.webhookHandle(req, res)` (Express-совместимо), `bot.webhookEvent()` для serverless                                    |
| Polling         | `bot.launch()`                                                 | `bot.startPolling()`                                                                                                       |
| Кнопки          | `Markup.keyboard()`, `Markup.inlineKeyboard()`                 | `ctx.buttons.addBtn().addLink().row()`, `defineAction()`                                                                   |
| Медиа           | `ctx.replyWithPhoto`, `ctx.replyWithDocument`, `Input`         | `ctx.card.images`, `sendDocument()`, `controller.api.sendPhoto()` / `sendDocument()`                                       |
| Ошибки          | `bot.catch((error) => ...)`                                    | `try/catch` в обработчике; ошибка пишется в лог, платформа получает валидный ответ                                         |
| Тесты           | `bot.handleUpdate()` или мок контекста                         | `BotTest.simulate()` / `run()` и `replayConversation()` из `umbot/test`                                                    |

До (Telegraf, Telegram):

```ts
import { Markup, Telegraf, session } from 'telegraf';

const bot = new Telegraf(process.env.TELEGRAM_TOKEN ?? '');
bot.use(session());
bot.start((ctx) => ctx.reply('Что закажете?'));
bot.command('order', (ctx) =>
    ctx.reply('Выберите напиток', Markup.keyboard(['Латте', 'Капучино']).oneTime().resize()),
);
bot.hears('Латте', (ctx) => {
    ctx.session.drink = 'латте';
    return ctx.reply('Готовим латте.');
});
bot.launch();
```

После (umbot, тот же сценарий и заодно Алиса, VK, MAX, Viber):

```ts
import { Bot } from 'umbot';
import { TelegramAdapter } from 'umbot/plugins';

const bot = new Bot();
bot.use(new TelegramAdapter(process.env.TELEGRAM_TOKEN));

const order = bot.defineAction<{ drink: string }>('order');
order.handle((data, ctx) => {
    // То же состояние, но оно сохраняется в userData через любой DB-адаптер.
    ctx.userData.drink = data.drink;
    ctx.text = data.drink === 'латте' ? 'Готовим латте.' : 'Готовим капучино.';
});

bot.addCommand('start', ['/start'], (_, ctx) => {
    ctx.text = 'Что закажете?';
    order.addBtn(ctx.buttons, 'Латте', { drink: 'латте' });
    order.addBtn(ctx.buttons, 'Капучино', { drink: 'капучино' });
});
```

Чего umbot не покрывает: плагины Telegraf и его `session`/`Scenes` не подключаются; привычные
`ctx.replyWith*` заменяются контроллером. Telegram-методы вне встроенных сценариев (опросы,
платежи, стикеры, реакции) не входят в универсальный контроллер — их вызывают через
`TelegramRequest` или собственный код. Подробности — в
[контракте адаптера](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/platform-integration#telegram)
и [рецептах](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/recipes).

## grammY

Официальная документация: [grammy.dev](https://grammy.dev/), гайды —
[middleware](https://grammy.dev/guide/middleware), [filter queries](https://grammy.dev/guide/filter-queries),
[деплой и polling/webhook](https://grammy.dev/guide/deployment-types), плагины —
[session](https://grammy.dev/plugins/session) и [conversations](https://grammy.dev/plugins/conversations).

| Задача          | grammY                                                      | umbot                                                                                                  |
| --------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Команда         | `bot.command('order', handler)`                             | `bot.addCommand('order', ['order', 'заказать'], handler)`                                              |
| Текст и фильтры | `bot.hears()`, `bot.on('message:text')`, filter queries     | `addCommand` со слотами или `addEvent('message')`; `addAction` / `defineAction` — для кнопок с payload |
| Middleware      | `bot.use((ctx, next) => ...)`                               | `bot.use(async (ctx, next) => ...)`, `beforeCommand()`                                                 |
| Сценарий        | `conversations` plugin, `Menu` plugin                       | `addForm()` / `startForm()`, `addStep()`, `defineMenu()`                                               |
| Сессия          | `session()` plugin и свой storage adapter                   | `ctx.userData` встроен; хранилище — платформенный state, DB-адаптер или память                         |
| Update types    | Строго типизированный `ctx`, `ctx.msg`, `ctx.callbackQuery` | Универсальные поля контроллера и `ctx.requestObject`; события через `eventType`                        |
| Webhook         | `webhookCallback(bot, 'express')` и адаптеры фреймворков    | `bot.webhookHandle(req, res)` (любой HTTP-сервер), `bot.webhookEvent()` для serverless                 |
| Polling         | `bot.start()`                                               | `bot.startPolling()`                                                                                   |
| Кнопки          | `InlineKeyboard`, `Keyboard`                                | `ctx.buttons.addBtn().addLink().row()`, `defineAction()`, `defineMenu()`                               |
| Медиа           | `ctx.replyWithPhoto`, `InputFile`                           | Карточки `ctx.card`, `sendDocument()`, `controller.api.sendPhoto()` / `sendDocument()`                 |
| Ошибки          | `bot.catch()` и `BotError`                                  | `try/catch` в обработчике, логирование ядром; для LLM — `LlmError`                                     |
| Тесты           | `grammY`-emu/моки контекста                                 | `BotTest.simulate()` / `run()`, `replayConversation()`                                                 |

До (grammY, Telegram):

```ts
import { Bot, InlineKeyboard, session } from 'grammy';

const bot = new Bot(process.env.TELEGRAM_TOKEN ?? '');
bot.use(session({ initial: () => ({ drink: '' }) }));
bot.command('order', async (ctx) => {
    await ctx.reply('Выберите напиток', {
        reply_markup: new InlineKeyboard()
            .text('Латте', 'drink:latte')
            .text('Капучино', 'drink:cappuccino'),
    });
});
bot.hears(/drink:(.+)/, async (ctx) => {
    ctx.session.drink = ctx.match[1] ?? '';
    await ctx.reply(`Готовим ${ctx.session.drink}.`);
});
bot.start();
```

После (umbot, тот же сценарий):

```ts
import { Bot } from 'umbot';
import { TelegramAdapter } from 'umbot/plugins';

const bot = new Bot();
bot.use(new TelegramAdapter(process.env.TELEGRAM_TOKEN));

const order = bot.defineAction<{ drink: string }>('order');
order.handle((data, ctx) => {
    ctx.userData.drink = data.drink;
    ctx.text = `Готовим ${data.drink}.`;
});

bot.addCommand('order', ['order', 'заказать'], (_, ctx) => {
    ctx.text = 'Выберите напиток';
    order.addBtn(ctx.buttons, 'Латте', { drink: 'латте' });
    order.addBtn(ctx.buttons, 'Капучино', { drink: 'капучино' });
});
```

Чего umbot не покрывает: плагины grammY (`conversations`, `menu`, `hydrate`, плагины
локализации) не переносятся; свой `session`-адаптер не подключается — вместо него DB-адаптер
umbot или `MemorySessionStorage`. Telegram-специфичные методы вне контроллера доступны через
API-клиент платформы, а не общим API. Фильтры `bot.on` богаче универсальных слотов, поэтому
сложные условия переносятся в middleware или `addEvent` с разбором `ctx.requestObject`.

## vk-io

Официальная документация: [negezor.github.io/vk-io](https://negezor.github.io/vk-io/),
репозиторий и примеры — [negezor/vk-io](https://github.com/negezor/vk-io) (в частности
`docs/examples/simple-updates-bot.js` и `simple-keyboard-bot.js`).

| Задача            | vk-io                                              | umbot                                                                                 |
| ----------------- | -------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Приём обновлений  | `vk.updates.on('message_new', (ctx, next) => ...)` | `addEvent()` / `addCommand()` / `addAction()`; адаптер `VkAdapter` разбирает события  |
| Команда           | `HearManager` / `@vk-io/hear`, разбор `ctx.text`   | `bot.addCommand(name, slots, handler)`                                                |
| Middleware        | `vk.updates.on()` + `next()`                       | `bot.use(async (ctx, next) => ...)`, `beforeCommand()`                                |
| Сцены и сессии    | `@vk-io/scenes`, `@vk-io/session`                  | `addForm()` / `startForm()`, `addStep()`, `ctx.userData` встроено                     |
| Payload кнопки    | `ctx.messagePayload`                               | `ctx.payload`, `addAction()` / `defineAction()`                                       |
| Клавиатуры        | `Keyboard.builder().textButton(...).row()`         | `ctx.buttons.addBtn().addLink().row()`; карусель — карточки `ctx.card`                |
| Загрузка медиа    | `UploadManager` + `context.sendPhotos()`           | `ctx.card` / `sendDocument()` / `controller.api.sendPhoto()`; загрузку делает адаптер |
| Long Poll         | `vk.updates.start()`                               | `bot.startPolling()` (Bots Long Poll; включается в настройках сообщества)             |
| Webhook           | Свой HTTP-обработчик и `vk.updates`                | `bot.webhookHandle(req, res)` (Callback API, поле `secret`) или `bot.webhookEvent()`  |
| Прямые вызовы API | `vk.api.messages.send({...})`                      | `VkRequest` (`umbot/plugins`) для методов платформы или свой код                      |
| Тесты             | Заглушки `vk.updates`/API                          | `BotTest.simulate()` / `run()`, `replayConversation()`                                |

До (vk-io):

```ts
import { Keyboard, VK } from 'vk-io';

const vk = new VK({ token: process.env.VK_TOKEN ?? '' });
vk.updates.on('message_new', async (context, next) => {
    const text = context.text?.toLowerCase() ?? '';
    if (text === '/start' || text === 'заказать') {
        await context.send({
            message: 'Что закажете?',
            keyboard: Keyboard.builder()
                .textButton({ label: 'Латте', payload: { drink: 'латте' } })
                .textButton({ label: 'Капучино', payload: { drink: 'капучино' } })
                .oneTime(),
        });
        return;
    }
    const drink = context.messagePayload?.drink;
    if (drink) {
        await context.send(`Готовим ${drink}.`);
        return;
    }
    return next();
});
vk.updates.start().catch(console.error);
```

После (umbot, VK и остальные платформы одним кодом):

```ts
import { Bot } from 'umbot';
import { VkAdapter } from 'umbot/plugins';

const bot = new Bot();
bot.use(new VkAdapter(process.env.VK_TOKEN));

const order = bot.defineAction<{ drink: string }>('order');
order.handle((data, ctx) => {
    ctx.userData.drink = data.drink;
    ctx.text = `Готовим ${data.drink}.`;
});

bot.addCommand('start', ['/start', 'заказать'], (_, ctx) => {
    ctx.text = 'Что закажете?';
    order.addBtn(ctx.buttons, 'Латте', { drink: 'латте' });
    order.addBtn(ctx.buttons, 'Капучино', { drink: 'капучино' });
});
// Локально: bot.startPolling(); в продакшене — вебхук через bot.webhookHandle().
```

Чего umbot не покрывает: `vk.api.*` не заменён единым универсальным API — VK-специфичные
методы (опросы, истории, платежи, произвольные вложения) вызываются через `VkRequest` или
напрямую. `@vk-io/session` и `@vk-io/scenes` не совместимы с `ctx.userData` и формами umbot;
состояние нужно перенести. Карусель в umbot — карточки `ctx.card`, а не произвольная
`Keyboard`-разметка. Лимит текста VK в адаптере — 4096 символов (строже платформенных 9000),
лимит кнопок адаптера — 10, по 5 в ряду (платформа принимает до 40) ([лимиты платформ](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/platform-integration#лимиты-платформ)).

## yandex-dialogs-sdk

Официальная документация SDK:
[fletcherist/yandex-dialogs-sdk](https://github.com/fletcherist/yandex-dialogs-sdk) и
[npm](https://www.npmjs.com/package/yandex-dialogs-sdk); протокол навыков —
[Яндекс Диалоги](https://yandex.ru/dev/dialogs/alice/doc/ru/).

| Задача         | yandex-dialogs-sdk                                              | umbot                                                                                          |
| -------------- | --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Навык и HTTP   | `new Alice()`, `alice.listen(3001, '/')`                        | `new Bot()` + `AlisaAdapter`; `bot.start(host, port)` или `webhookHandle()` / `webhookEvent()` |
| Команды        | `alice.command('...', handler)`, `alice.any(...)`               | `bot.addCommand(name, slots, handler)`, `FALLBACK_COMMAND` для последнего шанса                |
| Сцены          | `Scene`, `Stage`, `ctx.enter()` / `ctx.leave()`                 | `addStep()`, `addForm()` / `startForm()`, `defineMenu()`                                       |
| Сессия         | `ctx.session.get()` / `set()`                                   | `ctx.userData` (платформенный state Алисы, DB-адаптер или память)                              |
| Ответ          | `Reply.text()`, `Reply.bigImageCard()`, `Reply.itemsListCard()` | `ctx.text`, `ctx.tts`, `ctx.buttons`, `ctx.card` (BigImage, ItemsList, ImageGallery)           |
| Кнопки         | `Markup.button()`                                               | `ctx.buttons.addBtn()`, `addLink()`, `defineAction()`                                          |
| NLU            | Произвольный разбор запроса вручную                             | `controller.nlu` и готовые извлечения (`getFio`, `getDateTime`), свой NLU-плагин               |
| Тесты без сети | Заглушки запроса и прямые вызовы обработчиков                   | `BotTest.simulate()` / `run()` из `umbot/test`                                                 |

До (yandex-dialogs-sdk):

```js
const { Alice, Markup, Reply } = require('yandex-dialogs-sdk');

const alice = new Alice();
alice.command(['заказать', 'start'], (ctx) =>
    Reply.text('Что закажете?', {
        buttons: [Markup.button('Латте'), Markup.button('Капучино')],
    }),
);
alice.any((ctx) => {
    ctx.session.set('lastDrink', 'выбран');
    return Reply.text('Готовим напиток.');
});
alice.listen(3001, '/');
```

После (umbot, Алиса и голосовые платформы тем же кодом):

```ts
import { Bot } from 'umbot';
import { AlisaAdapter } from 'umbot/plugins';

const bot = new Bot();
bot.use(new AlisaAdapter(process.env.ALISA_TOKEN));

const order = bot.defineAction<{ drink: string }>('order');
order.handle((data, ctx) => {
    ctx.userData.drink = data.drink;
    const answer = data.drink === 'латте' ? 'Готовим латте.' : 'Готовим капучино.';
    ctx.text = answer;
    ctx.tts = answer;
});

bot.addCommand('start', ['/start', 'заказать'], (_, ctx) => {
    ctx.text = 'Что закажете?';
    order.addBtn(ctx.buttons, 'Латте', { drink: 'латте' });
    order.addBtn(ctx.buttons, 'Капучино', { drink: 'капучино' });
});
```

Чего umbot не покрывает: кастомный APL и произвольные элементы интерфейса — адаптер отдаёт
документированные карточки Алисы (`BigImage`, `ItemsList`, `ImageGallery`), а не весь
конструктор ответа; сложные сценарии из `Stage` переносятся на шаги/формы или формы с
валидацией. Загрузка изображений через Images API SDK выполняется `YandexImageRequest`/`Preload`;
`alice.listen()` заменяется общим `bot.start()` или своим HTTP-сервером с `webhookHandle()`.
Для Алисы и Маруси нет long polling: локальная проверка — `BotTest`, реальная — через HTTPS-туннель
([приём обновлений](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/platform-integration#приём-обновлений)).

## Что umbot не покрывает

Границы общие для всех четырёх фреймворков, и их лучше знать до миграции:

- **Другие платформы.** В коробке семь платформ: Алиса, Маруся, SmartApp, Telegram, VK, MAX,
  Viber. Slack и WeChat — отдельные официальные пакеты
  ([реестр экосистемы](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/ecosystem)); WhatsApp и LINE
  официальных адаптеров не имеют — нужен собственный на `BasePlatform`.
- **Нативные методы платформ.** Опросы, платежи, стикеры, реакции, истории, произвольные
  вложения и прочие платформенные методы не сведены в один универсальный API контроллера.
  Часть закрыта адаптером и `controller.api`, остальное — через API-клиент платформы
  (`TelegramRequest`, `VkRequest`, `MaxRequest`, `ViberRequest`) или свой код.
- **APL и нестандартный UI.** Для Алисы адаптер формирует документированные карточки и кнопки,
  но не произвольный APL; для Telegram inline-режим поддержан (`addEvent('inline')` и
  `answerInlineQuery()` — [рецепт 17](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/recipes#рецепт-17-telegram-inline-mode)),
  а платформенные виджеты вроде опросов и мини-приложений — нет.
- **Плагины и экосистема фреймворков.** Middleware, сцены, session-хранилища и плагины Telegraf
  или grammY не подключаются. В umbot есть свои аналоги (`beforeCommand`, формы, `createI18n`,
  история сообщений, LLM-коннектор), но код переносится, а не импортируется.
- **Распределённые задачи.** Встроенного планировщика и общего Redis-хранилища в ядре нет:
  фоновые задачи запускает внешний cron/queue, а состояние для нескольких реплик даёт DB-адаптер
  или официальный `umbot-redis-adapter`.

Если нужного метода или платформы нет, расширение пишется по контракту
[адаптера платформы](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/platformAdapter) или
[адаптера БД](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/dbAdapter), а не патчится
ядро.
