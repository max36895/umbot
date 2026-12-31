# Экосистема umbot: реестр плагинов и адаптеров

Реестр помогает выбрать готовый адаптер платформы, хранилище или плагин для своего бота.
Проверьте, входит ли расширение в `umbot`, и установите отдельный пакет, если он нужен.
Если подходящего пакета нет, воспользуйтесь
[контрактами расширений](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/readme).

## Уровни расширений

Всё, что расширяет функциональность, подключается через `bot.use()` и реализует `IPlugin` или `IPluginFn`
(подробности — [архитектура расширений](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/readme)). На практике расширения делятся на три уровня:

| Уровень           | Кто поддерживает | Откуда берётся                                                                            |
| ----------------- | ---------------- | ----------------------------------------------------------------------------------------- |
| Встроенный        | команда umbot    | `umbot`, `umbot/plugins`, `umbot/extPlugins`, `umbot/middleware` — приходит с фреймворком |
| Официальный пакет | команда umbot    | отдельный npm-пакет в репозиториях автора фреймворка                                      |
| Сторонний пакет   | сообщество       | отдельный npm-пакет, прошедший [входные требования](#как-добавить-пакет-в-реестр) реестра |

## Что входит в umbot

Ставить отдельно ничего не нужно: всё перечисленное уже находится внутри `umbot`. Исключение —
`MongoAdapter`: ему нужен драйвер `mongodb` (`npm install mongodb@^7.9.1`), он подключается отдельно.

| Расширение                                                                   | Что делает                                                                                                      | Точка входа        | Документация                                                                                                   |
| ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | ------------------ | -------------------------------------------------------------------------------------------------------------- |
| Адаптеры платформ                                                            | Алиса, Маруся, Сбер SmartApp, Telegram, VK, MAX, Viber                                                          | `umbot/plugins`    | [Подключение платформ](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/platform-integration)                    |
| Адаптеры БД: `FileAdapter`, `MongoAdapter`                                   | Файловое хранилище для разработки и небольших проектов, MongoDB                                                 | `umbot/plugins`    | [Адаптер БД](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/dbAdapter)                                 |
| `createI18n`                                                                 | Каталоги переводов, формы множественного числа, fallback локалей, перевод ответов по локали запроса             | `umbot/plugins`    | [GUIDE](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/GUIDE)                                                  |
| `outboundRetry`                                                              | Повтор исходящих запросов при 429 и сетевых сбоях с учётом `Retry-After`                                        | `umbot/plugins`    | [HTTP-клиент](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/http-client)                                      |
| `sendDocument`                                                               | Исходящие документы и файлы без платформенных веток                                                             | `umbot/plugins`    | [GUIDE](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/GUIDE)                                                  |
| `getAttachments`, `downloadAttachmentFile`                                   | Нормализованные входящие вложения с ленивой загрузкой                                                           | `umbot/plugins`    | [GUIDE](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/GUIDE)                                                  |
| `createMessageHistory`, `MemoryMessageHistoryStore`, `DbMessageHistoryStore` | История сообщений: запись, пагинация, retention, память/БД/свой store                                           | `umbot/extPlugins` | [История сообщений](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/message-history)                            |
| `createLlmConnector`, `LlmError`                                             | LLM-агент: история, tools, гейт до вызова, allowlist инструментов, бюджет, отмена, повторы                      | `umbot/extPlugins` | [LLM-коннектор](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/llm)                                            |
| API-клиенты: `TelegramRequest`, `VkRequest`, `MaxRequest`, `ViberRequest`    | Прямые вызовы API платформ, включая `call(method)`                                                              | `umbot/plugins`    | [Контракт адаптера](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/platformAdapter)                    |
| Middleware                                                                   | `rateLimiter`, `authGuard`, `permissionGuard`, `commandPermissionGuard`, `requestId`, `maintenance`, `ipFilter` | `umbot/middleware` | [Middleware](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/middleware)                                        |
| Conformance kit                                                              | Проверка внешнего платформенного адаптера без сети и патчей ядра                                                | `umbot/test`       | [Conformance kit](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/testing#conformance-kit-внешнего-адаптера-32) |
| `Preload`                                                                    | Предзагрузка изображений и звуков на платформы с кэшем токенов                                                  | `umbot/preload`    | [GUIDE](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/GUIDE)                                                  |

Состав модуля `umbot/plugins` и выбор адаптера —
в [гайде по плагинам](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/src/plugins/README); каталог готовых middleware и
шаблон своего — в [README middleware](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/src/middleware/README).

## Официальные пакеты

В таблице приведены версии из репозиториев расширений. Наличие версии в таблице не гарантирует её публикацию в npm. Перед установкой проверьте `npm view <пакет> version peerDependencies`.

| Пакет                                                                      | Назначение                                                                    | Версия  | umbot    | Conformance kit  | Проверено  |
| -------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | ------- | -------- | ---------------- | ---------- |
| [umbot-knex-adapter](https://github.com/max36895/umbot-knex-adapter)       | Реляционные БД через Knex.js: PostgreSQL, MySQL/MariaDB, SQLite, MSSQL        | `1.2.0` | `^3.2.0` | не применим (БД) | 24.12.2026 |
| [umbot-ydb-adapter](https://github.com/max36895/umbot-ydb-adapter)         | YDB (Yandex Database): хранилище для навыков и ботов в Yandex Cloud Functions | `1.1.0` | `^3.2.0` | не применим (БД) | 24.12.2026 |
| [umbot-redis-adapter](https://github.com/max36895/umbot-redis-adapter)     | Redis: общее состояние, токены медиа и TTL для нескольких экземпляров         | `1.0.0` | `^3.2.0` | не применим (БД) | 24.12.2026 |
| [umbot-wechat-adapter](https://github.com/max36895/umbot-wechat-adapter)   | WeChat Official Account (Weixin)                                              | `1.3.0` | `^3.2.0` | да               | 24.12.2026 |
| [umbot-slack-adapter](https://github.com/max36895/umbot-slack-adapter)     | Slack — адаптер платформы (отдельный пакет)                                   | `0.3.0` | `^3.2.0` | да               | 24.12.2026 |
| [umbot-discord-adapter](https://github.com/max36895/umbot-discord-adapter) | Discord: Gateway, Interactions, кнопки, карточки-embed, файлы                 | `1.0.0` | `^3.2.0` | да               | 24.12.2026 |

Диапазон `umbot` указан по `package.json` каждого расширения. Платформенные адаптеры
`umbot-slack-adapter` (`0.3.0`), `umbot-wechat-adapter` (`1.3.0`) и `umbot-discord-adapter` (`1.0.0`),
адаптер Redis `umbot-redis-adapter` (`1.0.0`), а также пакеты координации
[`umbot-redis-coordination`](https://github.com/max36895/umbot-redis-coordination) — реализации `IDeliveryDedup`
и `ITurnQueue` на Redis и [`umbot-db-coordination`](https://github.com/max36895/umbot-db-coordination) — те же
контракты на PostgreSQL, MySQL/MariaDB и SQLite через Knex — лежат в отдельных репозиториях.
При проверке 24.12.2026 в npm опубликованы более старые версии `umbot-knex-adapter` (`1.1.0`),
`umbot-ydb-adapter` (`1.0.1`) и `umbot-wechat-adapter` (`1.1.0`); `umbot-redis-adapter`, `umbot-slack-adapter`,
`umbot-discord-adapter` и пакеты координации реестр вернул с HTTP 404. Перед установкой по имени проверьте,
появилась ли публикация.

«Не заявлен» в колонке conformance означает, что пакет не публиковал отчёт `runAdapterConformance`; для новых
платформенных пакетов прогон обязателен (см. ниже). Conformance для координации — `runCoordinationConformance`
в Redis-пакете (набор не зависит от Redis).

## Сторонние пакеты

Пока пусто. Таблица пополняется по мере появления пакетов, прошедших [входные требования](#как-добавить-пакет-в-реестр).

| Пакет | Назначение | Версия | umbot | Conformance kit | Проверено |
| ----- | ---------- | ------ | ----- | --------------- | --------- |
| —     | —          | —      | —     | —               | —         |

## Соглашение об именовании и совместимости

### Имя пакета

Шаблон — `umbot-<domain>-<name>`, где `domain` — платформа, хранилище или назначение (`telegram`, `vk`, `max`,
`knex`, `ydb`, `wechat`, `slack`, `llm`, `redis`, `db`), а `name` — роль расширения (`adapter`, `middleware`,
`plugin`, `coordination`).

Имя npm-пакета, имя репозитория и имя папки совпадают: `umbot-<domain>-<name>`. Примеры: `umbot-knex-adapter`,
`umbot-wechat-adapter`.

### Совместимость с umbot

- В `peerDependencies` указывается диапазон от минимальной версии umbot, на которой пакет реально проверен:
  например, `"umbot": "^3.1.0"` покрывает 3.1+ (но не 3.0.x); если пакет проверен только на 3.2,
  укажите `^3.2.0`. Завышать диапазон «на всякий случай» не нужно —
  это скрывает непроверенные версии.
- Используйте только публичные точки входа: `umbot`, `umbot/plugins`, `umbot/extPlugins`, `umbot/middleware`,
  `umbot/test`, `umbot/utils`, `umbot/validate`, `umbot/preload`, `umbot/build`. Импорты из `dist/` и внутренних папок
  не гарантируются.
- Публичный API umbot следует semver: В пределах `3.x` методы, классы и точки входа не удаляются.
  Изменения, которые требуют правки кода расширения (включая типы), перечисляются в блоке «Миграция»
  CHANGELOG соответствующего релиза — проверяйте его перед обновлением.
- Свой пакет версионируйте по semver: ломающее изменение поведения — мажорная версия пакета.

### Бейдж совместимости

Добавьте бейдж в README пакета, чтобы заявленный диапазон был виден до установки:

```text
[![umbot ^3.1](https://img.shields.io/badge/umbot-%5E3.1-blue)](https://www.npmjs.com/package/umbot)
```

## Как добавить пакет в реестр

1. **Проверьте контракт.** Платформенный адаптер прогоняется через conformance kit из `umbot/test`
   ([инструкция](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/testing#conformance-kit-внешнего-адаптера-32)), адаптер БД — по [спецификации внешнего адаптера](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/external-db-adapter-spec). Отчёт или ссылку на CI приложите к заявке.
2. **Оформите пакет.** Имя по шаблону, `peerDependencies` с проверенным диапазоном umbot, README с бейджем
   совместимости и примером `bot.use()`.
3. **Откройте PR в этот реестр.** Добавьте строку в «Официальные» или «Сторонние пакеты»: имя, назначение,
   версия, диапазон umbot, статус conformance kit и дата проверки. PR проходит ревью: устанавливаемость,
   публичные импорты, отсутствие секретов в репозитории.
4. **Обновляйте строку.** При выпуске мажорной или минорной версии пакета, смене диапазона umbot или
   conformance-отчёта — отдельный PR. Дата в колонке «Проверено» меняется только после фактической проверки.

## Рецепт: найти, установить, подключить

1. Найдите пакет в таблице выше.
2. Установите его вместе с peer-зависимостями:

    ```bash
    npm install umbot umbot-knex-adapter knex pg
    ```

3. Подключите одной строкой — остальной код бота не меняется:

    ```ts
    import { Bot } from 'umbot';
    import { TelegramAdapter } from 'umbot/plugins';
    import { KnexAdapter } from 'umbot-knex-adapter';

    const bot = new Bot()
        .use(new TelegramAdapter(process.env.TELEGRAM_TOKEN))
        .use(new KnexAdapter({ host: 'localhost', database: 'bot_db', options: { client: 'pg' } }));
    ```

4. Проверьте `peerDependencies` пакета: если ваш `umbot` младше указанного диапазона, обновите фреймворк.

Если нужного пакета нет — напишите своё расширение: [платформенный адаптер](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/platformAdapter), [адаптер БД](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/dbAdapter) или [функциональный плагин](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/readme). Готовый каркас создаёт CLI:
`npx umbot add platform <Name>`, `npx umbot add db <Name>`, `npx umbot add middleware <name>`.

## Актуальность реестра

- Строка без подтверждённой даты не считается проверенной: колонка «Проверено» заполняется после
  установки заявленной версии и сверки диапазона `umbot` с npm.
- Реестр ревизуется при каждом минорном релизе umbot. Устаревшая строка (пакет не устанавливается,
  диапазон несовместим, репозиторий недоступен) удаляется или помечается «требует проверки».
- Версии в таблицах — не рекомендация обновиться, а снимок на дату проверки. Актуальную версию всегда
  показывает npm.

## См. также

- [Архитектура расширений: плагины и адаптеры](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/readme)
- [Контракт платформенного адаптера](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/platformAdapter)
- [Контракт адаптера базы данных](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/dbAdapter)
- [Middleware](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/middleware)
- [Conformance kit внешнего адаптера](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/testing#conformance-kit-внешнего-адаптера-32)
