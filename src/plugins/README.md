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
(Telegram, VK, MAX, Viber) и `fullPlatforms` (все платформы сразу). Подключать адаптеры по одному стоит, только
если нужно явно ограничить список платформ.

## Адаптеры платформ

| Класс             | Платформа     | Что передать в конструктор                          | Документация                                                                  |
| ----------------- | ------------- | --------------------------------------------------- | ----------------------------------------------------------------------------- |
| `AlisaAdapter`    | Яндекс Алиса  | OAuth-токен приложения                              | [Алиса](../docs/platform-integration.md#создание-навыков-для-алисы)           |
| `MarusiaAdapter`  | Маруся        | Токен не обязателен; подпись вебхука — опционально  | [Маруся](../docs/platform-integration.md#создание-навыка-для-маруси)          |
| `SmartAppAdapter` | Сбер SmartApp | Без токена — аутентификация через экосистему Сбера  | [SmartApp](../docs/platform-integration.md#создание-навыка-для-сбер-smartapp) |
| `TelegramAdapter` | Telegram      | Токен бота из BotFather                             | [Telegram](../docs/platform-integration.md#создание-бота-для-telegram)        |
| `VkAdapter`       | ВКонтакте     | Токен сообщества и `vk_secret_key` для Callback API | [VK](../docs/platform-integration.md#создание-бота-для-vk)                    |
| `MaxAdapter`      | MAX           | Токен бота и `secret` для подписи вебхука           | [MAX](../docs/platform-integration.md#создание-бота-для-max)                  |
| `ViberAdapter`    | Viber         | Токен бота                                          | [Viber](../docs/platform-integration.md#создание-бота-для-viber)              |

Лимиты, поддерживаемые события и особенности каждой платформы — в [подключении платформ](../docs/platform-integration.md).
Адаптер, которого нет в таблице, подключается как сторонний пакет: см. [реестр](../docs/ecosystem.md).

## Адаптеры баз данных

| Класс          | Хранилище | Когда использовать                                                   |
| -------------- | --------- | -------------------------------------------------------------------- |
| `FileAdapter`  | Файлы     | Разработка, тесты и небольшие проекты (один процесс, без блокировок) |
| `MongoAdapter` | MongoDB   | Продакшен с внешней БД                                               |

Внешние адаптеры — `umbot-knex-adapter` (PostgreSQL, MySQL/MariaDB, SQLite, MSSQL) и `umbot-ydb-adapter`
(YDB) — перечислены в [реестре](../docs/ecosystem.md). Как написать свой:
[контракт адаптера БД](../docs/adapter/dbAdapter.md) и
[спецификация внешнего адаптера](../docs/adapter/external-db-adapter-spec.md).

## Функциональные плагины

| Экспорт                                             | Что делает                                                               | Документация                                                              |
| --------------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------- |
| `createI18n(options)`                               | Каталоги переводов, формы множественного числа, fallback локалей         | [GUIDE](../docs/GUIDE.md)                                                 |
| `outboundRetry(options)`                            | Повтор исходящих запросов при 429 и сетевых сбоях с учётом `Retry-After` | [HTTP-клиент](../docs/http-client.md)                                     |
| `sendDocument(ctx, file)`                           | Отправка документа или файла без платформенных веток                     | [GUIDE](../docs/GUIDE.md)                                                 |
| `getAttachments(ctx)`                               | Нормализованные входящие вложения с ленивой загрузкой                    | [GUIDE](../docs/GUIDE.md)                                                 |
| `downloadAttachmentFile(appContext, url, options?)` | Общая загрузка файла вложения, в том числе для своего адаптера           | [Контракт адаптера](../docs/adapter/platformAdapter.md#входящие-вложения) |

## API-клиенты и хелперы адаптеров

| Экспорт                                                                         | Назначение                                                                                |
| ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `TelegramRequest`, `VkRequest`, `MaxRequest`, `ViberRequest`                    | Прямые вызовы API платформ, включая универсальный `call(method)`                          |
| `makePlatformApi`, `makeTelegramApi`, `makeVkApi`, `makeMaxApi`, `makeViberApi` | Сборка API-фасада для `controller.api`                                                    |
| `BasePlatformAdapter`, `BaseDbAdapter`                                          | Базовые классы для своих адаптеров                                                        |
| `pUtils`                                                                        | Общие хелперы адаптеров: токены изображений и звуков, нормализация payload, типы апдейтов |

Подробности контракта — в [контракте платформенного адаптера](../docs/adapter/platformAdapter.md).

## Своё расширение

Каркас с тестом создаёт CLI — это быстрее, чем писать файлы с нуля:

```bash
npx umbot add platform MyPlatform
npx umbot add db MyDatabase
npx umbot add middleware myMiddleware
```

| Что пишете            | Контракт                                                               | Дополнительно                                                                 |
| --------------------- | ---------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Адаптер платформы     | [Контракт платформенного адаптера](../docs/adapter/platformAdapter.md) | [Скилл для ИИ-агента](../../.agents/skills/umbot-platform-add/SKILL.md)       |
| Адаптер БД            | [Контракт адаптера БД](../docs/adapter/dbAdapter.md)                   | [Спецификация внешнего адаптера](../docs/adapter/external-db-adapter-spec.md) |
| Middleware            | [Middleware](../docs/middleware.md)                                    | [Скилл для ИИ-агента](../../.agents/skills/umbot-add-middleware/SKILL.md)     |
| Функциональный плагин | [Архитектура расширений](../docs/adapter/readme.md)                    | `createPlugin()` из `umbot`                                                   |

Платформенный адаптер проверяется [conformance kit](../docs/testing.md#conformance-kit-внешнего-адаптера-32)
до публикации: набор сценариев ловит ошибки контракта без сети и патчей ядра.

## Внешние пакеты

Пакеты, которые не входят в `umbot` и устанавливаются отдельно. Имя пакета — `umbot-<domain>-<name>`;
версии, диапазоны `umbot`, conformance-статус и порядок добавления своего пакета — в
[реестре экосистемы](../docs/ecosystem.md).

| Пакет                  | Что подключает                                                        | npm                                                       | Репозиторий                                                |
| ---------------------- | --------------------------------------------------------------------- | --------------------------------------------------------- | ---------------------------------------------------------- |
| `umbot-knex-adapter`   | Адаптер БД: PostgreSQL, MySQL/MariaDB, SQLite, MSSQL через Knex.js    | [npm](https://www.npmjs.com/package/umbot-knex-adapter)   | [GitHub](https://github.com/max36895/umbot-knex-adapter)   |
| `umbot-ydb-adapter`    | Адаптер БД: YDB (Yandex Database), включая Yandex Cloud Functions     | [npm](https://www.npmjs.com/package/umbot-ydb-adapter)    | [GitHub](https://github.com/max36895/umbot-ydb-adapter)    |
| `umbot-wechat-adapter` | Адаптер платформы: WeChat Official Account (Weixin)                   | [npm](https://www.npmjs.com/package/umbot-wechat-adapter) | [GitHub](https://github.com/max36895/umbot-wechat-adapter) |
| `umbot-slack-adapter`  | Адаптер платформы: Slack — в разработке, npm-пакет ещё не опубликован | —                                                         | —                                                          |

Сторонних пакетов, прошедших входные требования, пока нет — таблица дополняемая. Для своего пакета:
`peerDependencies` с проверенным диапазоном `"umbot": "^3.x"`, импорт только публичных точек входа,
для платформенного адаптера — прогон [conformance kit](../docs/testing.md#conformance-kit-внешнего-адаптера-32).
