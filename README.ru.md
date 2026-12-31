# umbot

[English](https://www.maxim-m.ru/docs/umbot/en/) | **Русский**

`umbot` — TypeScript-фреймворк для чат-ботов и голосовых навыков. Логика разговора пишется один раз и подключается к
Telegram, VK, MAX, Viber, Яндекс Алисе, Сбер Салюту или Марусе через адаптеры. Для существующих навыков Маруси есть
встроенный адаптер.

[![npm version](https://badge.fury.io/js/umbot.svg)](https://www.npmjs.com/package/umbot)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![TypeScript](https://img.shields.io/badge/TypeScript-Ready-blue)](https://www.typescriptlang.org/)

[Документация на русском](https://www.maxim-m.ru/docs/umbot/) ·
[Примеры](https://github.com/max36895/umbot/tree/main/examples) ·
[Issues](https://github.com/max36895/umbot/issues)

## Быстрый старт

### 1. Локальная симуляция

С Node.js 20.20.2 или новее вставьте весь блок в терминал в пустом каталоге. Локальная симуляция Telegram
не требует аккаунта, токена или сервера.

```bash
npm init -y
npm install umbot
node -e "
const { BotTest } = require('umbot/test');
const { TelegramAdapter } = require('umbot/plugins');

const bot = new BotTest().use(new TelegramAdapter());
bot.addCommand('hello', ['hello'], (_, ctx) => {
    ctx.text = 'Hello from umbot!';
    console.log(ctx.text);
});

bot.simulate('hello', { userId: '12345' })
    .finally(() => bot.close())
    .catch((error) => {
        console.error(error);
        process.exitCode = 1;
    });
"
```

Последняя строка вывода — `Hello from umbot!`: её печатает `console.log(ctx.text)` в обработчике. Для Telegram `simulate()` возвращает `'ok'`; передайте `{ userId: '12345', withDetails: true }`, чтобы прочитать текст ответа из `details.text`. Чтобы увидеть тот же сценарий в Telegram, перейдите к проекту на TypeScript ниже.

### 2. Запуск бота в Telegram

Создайте тестового бота командой `/newbot` в [@BotFather](https://t.me/BotFather). Сохраните токен и ссылку на бота из ответа.
Подробности есть в [учебнике Telegram](https://core.telegram.org/bots/tutorial#obtain-your-bot-token).

CLI работает на Node.js 20.20.2 или новее, а сгенерированный проект требует Node.js 24 или новее (`engines`): сгенерируйте минимальный проект на TypeScript и установите зависимости.

```bash
npx umbot create echo --minimal
cd echo
npm install
```

Укажите `TELEGRAM_TOKEN` в сгенерированном `.env` в корне проекта `echo`.

```dotenv
TELEGRAM_TOKEN=paste_your_token_here
```

Сгенерированный `.gitignore` исключает `.env`, чтобы токен не попал в репозиторий.

Замените содержимое `src/index.ts` кодом бота из примера.

```ts
import { Bot } from 'umbot';
import { TelegramAdapter } from 'umbot/plugins';

const bot = new Bot().setAppConfig({ env: './.env' }).use(new TelegramAdapter());

bot.addCommand('hello', [/^\/start(?:\s|$)/, /^hello$/], (_, ctx) => {
    ctx.text = 'Hello! Send me a message and I will repeat it.';
});

bot.addCommand('*', [], (_, ctx) => {
    ctx.text = `You said: ${ctx.originalUserCommand ?? ''}`;
});

bot.startPolling().catch(() => {
    console.error('Could not start polling. Check the bot configuration and logs.');
    process.exitCode = 1;
});
```

Соберите и запустите бота из корня проекта `echo`.

```bash
npm run build
npm start
```

Откройте бота и отправьте `/start` или `hello`. Бот ответит `Hello! Send me a message and I will repeat it.`
На `Mixed Case` он ответит `You said: Mixed Case`. Чтобы остановить бота, нажмите **Ctrl+C**.

Для long polling публичный URL не нужен. Используйте тестового бота без активного вебхука и других polling-процессов.
Настройка вебхуков и диагностика описаны в
[руководстве по началу работы](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/getting-started).

## Почему `umbot`?

Фреймворк отделяет логику разговора от форматов запросов и ответов платформ:

- **Общая логика разговора.** Переиспользуйте обработчики команд на подключённых платформах.
- **Общие компоненты ответа.** Текст, кнопки, карточки, изображения, аудио и TTS через один интерфейс.
- **Состояние и хранение.** Данные сессии и пользователя, кеш токенов медиа и адаптеры баз данных.
- **Инструменты TypeScript.** Типизированный API, генератор проектов, каркасы адаптеров и консольное тестирование через `BotTest`.
- **Расширяемость.** Новый адаптер платформы или БД подключается без изменений ядра.
- **Проверка регулярных выражений.** Встроенная защита от небезопасных шаблонов команд.

Небольшие боты можно писать на callback-командах, а для больших разговоров использовать класс `BotController`.
Подключение адаптера добавляет платформу; платформенные возможности при этом могут потребовать отдельной обработки.

## Поддерживаемые платформы

| Платформа          | Идентификатор | Общие возможности                                                                                         |
| :----------------- | :------------ | :-------------------------------------------------------------------------------------------------------- |
| Telegram           | `telegram`    | Текст, inline- и reply-клавиатуры, фото и медиагруппы, голос, callback, inline-запросы, события сообщений |
| VK                 | `vk`          | Текст, клавиатуры, карусели, голос, callback-кнопки                                                       |
| MAX                | `max_app`     | Текст, inline-клавиатуры, изображения, аудио, callback, deep-link `bot_started`                           |
| Viber              | `viber`       | Текст, клавиатуры, rich media; новые боты требуют коммерческих условий                                    |
| Яндекс.Алиса       | `alisa`       | Протокол навыков: текст, TTS, кнопки, карточки, звуки, состояние, авторизация                             |
| Сбер Салют         | `smart_app`   | Протокол SmartApp: текст, озвучка, кнопки, карточки, состояние                                            |
| Маруся             | `marusia`     | Протокол навыков для существующих навыков; регистрация новых навыков закрыта                              |
| **Ваша платформа** | `...`         | Реализуйте адаптер платформы                                                                              |

Telegram, VK и MAX поддерживают и вебхуки, и long polling. Остальные встроенные адаптеры используют вебхуки.
Для вебхук-приложений используйте `bot.start()` вместо `bot.startPolling()`.
Способ проверки вебхуков зависит от платформы. Яндекс Алиса и Сбер Салют (SmartApp) присылают вебхуки без подписи.
Перед запуском бота с доступом к приватным данным или привилегированным действиям прочитайте
[настройку вебхука](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/configuration).
Логику разговора можно проверить без сети через `BotTest`.

Для отправки медиа и ответов на callback используйте `controller.api` на поддерживаемых платформах.
`bot.editMessage()` работает в Telegram, VK и MAX. Опросы, платежи и другие платформенные
операции — через API-клиенты платформ, например `TelegramRequest`, `VkRequest`,
`MaxRequest` и `ViberRequest` из `umbot/plugins`. Каждый клиент также предоставляет общий метод `call(method)`.
Некоторые директивы голосовых платформ требуют расширения соответствующего адаптера.

См. [интеграцию платформ](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/platform-integration)
для поддерживаемых событий, настройки и ограничений.

## Экосистема

Расширения подключаются через `bot.use()`.

| Пакет                                                                      | Назначение                                                                                 |
| :------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------- |
| [umbot-knex-adapter](https://github.com/max36895/umbot-knex-adapter)       | Реляционные БД через Knex.js: PostgreSQL, MySQL/MariaDB, SQLite, MSSQL                     |
| [umbot-ydb-adapter](https://github.com/max36895/umbot-ydb-adapter)         | YDB (Yandex Database): хранилище для навыков и ботов, в том числе в Yandex Cloud Functions |
| [umbot-redis-adapter](https://github.com/max36895/umbot-redis-adapter)     | Redis: общее состояние пользователей и токены медиа для нескольких экземпляров бота        |
| [umbot-wechat-adapter](https://github.com/max36895/umbot-wechat-adapter)   | WeChat Official Account (Weixin)                                                           |
| [umbot-slack-adapter](https://github.com/max36895/umbot-slack-adapter)     | Адаптер платформы Slack                                                                    |
| [umbot-discord-adapter](https://github.com/max36895/umbot-discord-adapter) | Discord: Gateway и Interactions, кнопки, карточки-embed, файлы                             |

Перед установкой проверьте наличие пакета в npm и его совместимость с umbot. Примеры установки и пакеты координации
для нескольких экземпляров бота собраны в [реестре расширений](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/ecosystem).

## Инструменты разработчика

CLI генерирует проекты и каркасы расширений:

```bash
npx umbot add platform MyPlatform
npx umbot add db MyDatabase
npx umbot add middleware myMiddleware
```

Сгенерированные адаптеры платформ компилируются и включают тест. Чтобы реализовать API платформы или базы данных,
см. [контракт адаптера платформы](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/platformAdapter)
и [контракт адаптера базы данных](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/external-db-adapter-spec).
Созданные CLI проекты требуют Node.js 24 (`engines`); сам фреймворк поддерживает Node.js 20.20.2 или новее.
CLI также предоставляет `doctor` для диагностики токенов и вебхуков и `webhook` для настройки Telegram и MAX.
См. [справочник CLI](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/cli/README).

### Визуальный редактор (Umbot Flow)

[Umbot Flow](https://flow.maxim-m.ru) позволяет собрать разговор на холсте и экспортировать JSON-файл.
Откройте **Проверить и экспортировать**, скачайте файл и скопируйте CLI-команду из диалога. Запустите её в папке со скачанным
файлом. Для экспорта с именем `flow.json` сначала проверьте сценарий, затем сгенерируйте проект:

```bash
npx umbot validate flow.json
npx umbot create from-flow flow.json --output ./my-bot
```

Имя файла зависит от названия проекта; если оно отличается от `flow.json`, используйте фактическое имя скачанного файла.

Для действий `http_request` указывайте конечный HTTP(S)-адрес сервиса и заполните переменные `HTTP_*`,
которые задают его адрес. Сгенерированный клиент возвращает перенаправления как ответы и ограничивает
тело ответа 5 МиБ.

Добавьте `--usecloud`, чтобы сгенерировать проект для Yandex Cloud Functions. Его `npm run deploy` собирает обработчик
и umbot в один JavaScript-файл перед загрузкой.
При файловом хранилище (по умолчанию) генерация завершается предупреждением в консоли и комментарием в
`src/index.ts`: используйте внешнюю БД, чтобы сохранять данные пользователей и шаги диалога между экземплярами функции.

См. [формат flow](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/json-format) для типов узлов и правил генерации.

## Производительность

Замеры и методика описаны в [BENCHMARKS](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/BENCHMARKS) и
[производительность и гарантии](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/performance-and-guarantees).
Базовые замеры не включают сетевые вызовы и операции с БД. Реальная пропускная способность приложения зависит от этих
сервисов и ваших обработчиков; результаты замеров не являются гарантией пропускной способности развёрнутого бота.

## Документация

Руководства на английском переведены с русского машиной. Сгенерированные страницы API по-прежнему содержат русские
JSDoc-комментарии. Английский README поддерживается отдельно.

- [Быстрый старт](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/getting-started)
- [Руководство](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/GUIDE)
- [Рецепты](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/recipes)
- [API Reference](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/api-reference)
- [Интеграция платформ](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/platform-integration)
- [Конфигурация и безопасность](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/configuration)
- [HTTP-клиент](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/http-client)
- [Middleware](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/middleware)
- [Тестирование](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/testing)
- [Развёртывание](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/deployment)
- [Диагностика](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/diagnostics)
- [История сообщений](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/message-history)
- [LLM-коннектор](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/llm)
- [Производительность и гарантии](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/performance-and-guarantees)
- [FAQ](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/FAQ)
- [Миграция с 2.x на 3.x](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/migration-2x-to-3x)
- [Переход с Telegraf, grammY, vk-io, yandex-dialogs-sdk](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/migration-from-frameworks)
- [Список изменений (русский)](https://github.com/max36895/umbot/blob/main/CHANGELOG.md)

[Документация на английском](https://www.maxim-m.ru/docs/umbot/en/) также доступна.

## Лицензия и поддержка

[MIT](./LICENSE).

Вопросы и предложения: [GitHub Issues](https://github.com/max36895/umbot/issues) или
[maximco36895@yandex.ru](mailto:maximco36895@yandex.ru).
[Telegram-группа](https://t.me/mm_universal_bot) и
[канал](https://t.me/joinchat/AAAAAFM8AcuniLTwBLuNsw) — преимущественно на русском.
