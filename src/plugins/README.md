# Плагины и адаптеры `umbot/plugins`

`umbot/plugins` — единая точка входа для расширений фреймворка: адаптеров платформ, адаптеров баз данных,
готовых функциональных плагинов и API-клиентов. Любое расширение подключается одной строкой через `bot.use()`,
и остальная бизнес-логика от этого не меняется.

```ts
import { Bot } from 'umbot';
import { TelegramAdapter, FileAdapter } from 'umbot/plugins';

const bot = new Bot().use(new TelegramAdapter(process.env.TELEGRAM_TOKEN)).use(new FileAdapter());
```

Для типовых наборов есть готовые константы: `voicePlatforms` (Алиса, Маруся, Сбер SmartApp), `botPlatforms`
(Telegram, VK, MAX, Viber) и `fullPlatforms` (все платформы сразу). Подключайте только те платформы,
которые действительно обслуживаете: лишний адаптер принимает запросы на том же URL и расширяет
поверхность вебхука.

## Адаптеры платформ

| Класс             | Платформа     | Что передать в конструктор                                  | Документация                                                                                  |
| ----------------- | ------------- | ----------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `AlisaAdapter`    | Яндекс Алиса  | OAuth-токен приложения                                      | [Алиса](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/platform-integration#алиса)            |
| `MarusiaAdapter`  | Маруся        | Токен не обязателен; подпись вебхука — опционально          | [Маруся](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/platform-integration#маруся)          |
| `SmartAppAdapter` | Сбер SmartApp | Без токена; `smartapp_application_id` — отсечь чужой трафик | [SmartApp](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/platform-integration#сбер-smartapp) |
| `TelegramAdapter` | Telegram      | Токен бота из BotFather                                     | [Telegram](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/platform-integration#telegram)      |
| `VkAdapter`       | ВКонтакте     | Токен сообщества; `vk_secret_key` — секрет Callback API     | [VK](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/platform-integration#vk)                  |
| `MaxAdapter`      | MAX           | Токен бота; `secret` — секрет вебхука                       | [MAX](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/platform-integration#max)                |
| `ViberAdapter`    | Viber         | Токен бота                                                  | [Viber](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/platform-integration#viber)            |

Лимиты, поддерживаемые события и особенности каждой платформы — в [подключении платформ](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/platform-integration).
Адаптер, которого нет в таблице, подключается как сторонний пакет: см. [реестр](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/ecosystem).

## Адаптеры баз данных

| Класс          | Хранилище | Когда использовать                                                   |
| -------------- | --------- | -------------------------------------------------------------------- |
| `FileAdapter`  | Файлы     | Разработка, тесты и небольшие проекты (один процесс, без блокировок) |
| `MongoAdapter` | MongoDB   | Продакшен с внешней БД                                               |

Для `MongoAdapter` нужен драйвер `mongodb`: `npm install mongodb@^7.9.1`. Он не входит в зависимости
`umbot` и загружается лениво при первом подключении.

Внешние адаптеры — `umbot-knex-adapter` (PostgreSQL, MySQL/MariaDB, SQLite, MSSQL),
`umbot-ydb-adapter` (YDB) и `umbot-redis-adapter` (Redis) — перечислены в
[реестре](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/ecosystem). Как написать свой:
[контракт адаптера БД](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/dbAdapter) и
[спецификация внешнего адаптера](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/external-db-adapter-spec).

## Функциональные плагины

| Экспорт                                             | Что делает                                                               | Документация                                                                                                  |
| --------------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| `createI18n(options)`                               | Каталоги переводов, формы множественного числа, fallback локалей         | [GUIDE](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/GUIDE)                                                 |
| `outboundRetry(options)`                            | Повтор исходящих запросов при 429 и сетевых сбоях с учётом `Retry-After` | [HTTP-клиент](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/http-client)                                     |
| `sendDocument(ctx, file)`                           | Отправка документа или файла без платформенных веток                     | [GUIDE](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/GUIDE)                                                 |
| `getAttachments(ctx)`                               | Нормализованные входящие вложения с ленивой загрузкой                    | [GUIDE](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/GUIDE)                                                 |
| `downloadAttachmentFile(appContext, url, options?)` | Общая загрузка файла вложения, в том числе для своего адаптера           | [Контракт адаптера](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/platformAdapter#входящие-вложения) |

### Дополнительные плагины (`umbot/extPlugins`)

Необязательные возможности вынесены в отдельную точку входа: импорт не меняет поведение `Bot`, плагины включаются
через `bot.use(...)`. Ядро от них не зависит.

| Экспорт                                              | Что делает                                                            | Документация                                                                        |
| ---------------------------------------------------- | --------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `createMessageHistory(options)`                      | История сообщений: запись, пагинация, retention, память/БД/свой store | [История сообщений](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/message-history) |
| `createLlmConnector(options)`                        | LLM-агент: история, tools, бюджет, отмена, повторы, `LlmError`        | [LLM-коннектор](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/llm)                 |
| `MemoryMessageHistoryStore`, `DbMessageHistoryStore` | Встроенные хранилища истории                                          | [История сообщений](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/message-history) |

## API-клиенты и хелперы адаптеров

| Экспорт                                                                         | Назначение                                                                                |
| ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `TelegramRequest`, `VkRequest`, `MaxRequest`, `ViberRequest`                    | Прямые вызовы API платформ, включая универсальный `call(method)`                          |
| `makePlatformApi`, `makeTelegramApi`, `makeVkApi`, `makeMaxApi`, `makeViberApi` | Сборка API-фасада для `controller.api`                                                    |
| `BasePlatformAdapter`, `BaseDbAdapter`                                          | Базовые классы для своих адаптеров                                                        |
| `pUtils`                                                                        | Общие хелперы адаптеров: токены изображений и звуков, нормализация payload, типы апдейтов |

Подробности контракта — в [контракте платформенного адаптера](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/platformAdapter).

## Своё расширение

Каркас с тестом создаёт CLI — это быстрее, чем писать файлы с нуля:

```bash
npx umbot add platform MyPlatform
npx umbot add db MyDatabase
npx umbot add middleware myMiddleware
```

| Что пишете            | Контракт                                                                                                   | Дополнительно                                                                                                     |
| --------------------- | ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Адаптер платформы     | [Контракт платформенного адаптера](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/platformAdapter) | Каркас: `npx umbot add platform <Name>`                                                                           |
| Адаптер БД            | [Контракт адаптера БД](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/dbAdapter)                   | [Спецификация внешнего адаптера](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/external-db-adapter-spec) |
| Middleware            | [Middleware](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/middleware)                                    | Каркас: `npx umbot add middleware <name>`                                                                         |
| Функциональный плагин | [Архитектура расширений](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/readme)                    | `createPlugin()` из `umbot`                                                                                       |

Платформенный адаптер проверяется [conformance kit](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/testing#conformance-kit-внешнего-адаптера-32)
до публикации: набор сценариев ловит ошибки контракта без сети и патчей ядра.

## Внешние пакеты

Пакеты, которые не входят в `umbot` и устанавливаются отдельно. Имя пакета — `umbot-<domain>-<name>`;
версии, диапазоны `umbot`, conformance-статус и порядок добавления своего пакета — в
[реестре экосистемы](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/ecosystem).

| Пакет                  | Что подключает                                                     | npm                                                       | Репозиторий                                                |
| ---------------------- | ------------------------------------------------------------------ | --------------------------------------------------------- | ---------------------------------------------------------- |
| `umbot-knex-adapter`   | Адаптер БД: PostgreSQL, MySQL/MariaDB, SQLite, MSSQL через Knex.js | [npm](https://www.npmjs.com/package/umbot-knex-adapter)   | [GitHub](https://github.com/max36895/umbot-knex-adapter)   |
| `umbot-ydb-adapter`    | Адаптер БД: YDB (Yandex Database), включая Yandex Cloud Functions  | [npm](https://www.npmjs.com/package/umbot-ydb-adapter)    | [GitHub](https://github.com/max36895/umbot-ydb-adapter)    |
| `umbot-redis-adapter`  | Адаптер БД: Redis — общее состояние, токены медиа и TTL            | — (с 3.2.0)                                               | [GitHub](https://github.com/max36895/umbot-redis-adapter)  |
| `umbot-wechat-adapter` | Адаптер платформы: WeChat Official Account (Weixin)                | [npm](https://www.npmjs.com/package/umbot-wechat-adapter) | [GitHub](https://github.com/max36895/umbot-wechat-adapter) |
| `umbot-slack-adapter`  | Адаптер платформы: Slack — публикуется вместе с umbot 3.2.0        | — (с 3.2.0)                                               | [GitHub](https://github.com/max36895/umbot-slack-adapter)  |

В таблице — официальные пакеты и пакеты, готовящиеся к публикации; сторонних пакетов, прошедших входные
требования, пока нет. Для своего пакета: `peerDependencies` с проверенным диапазоном `"umbot": "^3.x"`,
импорт только публичных точек входа, для платформенного адаптера — прогон
[conformance kit](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/testing#conformance-kit-внешнего-адаптера-32).
