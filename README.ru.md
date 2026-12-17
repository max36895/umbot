# umbot

[English](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/README) | **Русский**

`umbot` — TypeScript-фреймворк для голосовых навыков и чат-ботов. Вы описываете команды
и ответы, а адаптеры подключают их к Алисе, Сбер Салюту, Telegram, VK, MAX и Viber.
Для действующих навыков Маруси есть встроенный адаптер.

[![npm version](https://badge.fury.io/js/umbot.svg)](https://www.npmjs.com/package/umbot)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![TypeScript](https://img.shields.io/badge/TypeScript-Ready-blue)](https://www.typescriptlang.org/)
[![Supported Platforms](https://img.shields.io/badge/Platforms-7+-green)](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/platform-integration)

## Быстрый старт

Откройте терминал в пустом каталоге и вставьте блок целиком. Нужен Node.js 20.20.2 или новее.
Аккаунт Яндекса, токен и сервер для этой проверки не требуются.

```bash
npm init -y
npm install umbot
node -e "
const { BotTest } = require('umbot/test');
const { AlisaAdapter } = require('umbot/plugins');

const bot = new BotTest().use(new AlisaAdapter());
bot.addCommand('hello', ['привет'], (_, ctx) => {
    ctx.text = 'Привет! Это мой первый навык на umbot.';
});

bot.simulate('привет')
    .then((reply) => console.log(reply.response.text))
    .finally(() => bot.close())
    .catch((error) => {
        console.error(error);
        process.exitCode = 1;
    });
"
```

Последняя строка вывода — `Привет! Это мой первый навык на umbot.` Это текст ответа,
который адаптер Алисы сформировал из `ctx.text`. Измените реплику в обработчике и снова
выполните команду `node -e`, чтобы проверить новый ответ.

Теперь можно перенести этот обработчик в
[TypeScript-проект навыка](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/getting-started#запуск-http-сервера)
или запустить [чат-бота в Telegram](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/getting-started#отладка-с-реальной-платформой).
Если хотите добавить шаги и состояние, переходите к
[руководству по разработке бота](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/GUIDE).

## Почему `umbot`?

Фреймворк подходит для сценариев, где бот отвечает на команды, хранит состояние разговора
и показывает пользователю варианты действий. Один обработчик может использоваться в голосовом
навыке и мессенджере. Адаптеры отвечают за разбор запросов и совместимый формат ответа.

При переносе на другую платформу проверьте тип доставки, лимиты и возможности ответа.
Отправка медиа и ответы на callback-кнопки идут через `controller.api`, редактирование
сообщения — через `bot.editMessage()`. Опросы, платежи и другие платформенные операции —
через API-клиенты `TelegramRequest`, `VkRequest`, `MaxRequest` и `ViberRequest` из
`umbot/plugins`. Если нужны несколько реплик бота, заранее выберите подходящее хранилище
состояния и способ координации доставки.

- [Возможности и ограничения платформ](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/platform-integration)
- [Хранение состояния](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/GUIDE#состояние-разговора)
- [Развёртывание нескольких экземпляров](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/deployment#несколько-инстансов-и-координация)

## Поддерживаемые платформы

| Платформа          | Идентификатор | Что поддерживается                                                                                                    |
| :----------------- | :------------ | :-------------------------------------------------------------------------------------------------------------------- |
| Яндекс.Алиса       | `alisa`       | Протокол навыков: текст, TTS, кнопки, карточки, звуки, состояние, авторизация                                         |
| Сбер Салют         | `smart_app`   | Протокол SmartApp API: текст, озвучка, кнопки, карточки, состояние                                                    |
| Telegram           | `telegram`    | Базовый набор: текст, кнопки (inline и reply), фото и медиагруппы, голос, callback, inline-запросы, события сообщений |
| VK                 | `vk`          | Базовый набор: текст, клавиатура, карусель, голос, callback-кнопки                                                    |
| MAX                | `max_app`     | Базовый набор: текст, inline-клавиатура, изображения, аудио, callback, deep-link `bot_started`                        |
| Viber              | `viber`       | Базовый набор: текст, клавиатура, rich media. Боты Viber с 2024 года создаются только на коммерческих условиях        |
| Маруся             | `marusia`     | Протокол навыков. **VK закрыла создание новых навыков (20.12.2024)** — только для существующих                        |
| **Ваша платформа** | `...`         | За счет адаптеров                                                                                                     |

Основной набор покрывает текст, кнопки, карточки и медиа. Для платформенных функций
обращайтесь к API выбранного адаптера. Редактирование и удаление сообщений доступны через
общий API при поддержке со стороны платформы.

Платформы подключаются **через вебхук**, а Telegram, VK и MAX — ещё и через **long polling**:
`bot.startPolling()` вместо `bot.start()`, и для проверки бота на локальной машине не нужны ни HTTPS, ни туннель.
Алисе, Марусе, SmartApp и Viber нужен вебхук (для локальной проверки — туннель вроде ngrok). Без сети логику можно
проверить в консоли через `BotTest`. Проверку подписи вебхука Telegram и MAX включает одна команда:
`npx umbot webhook <telegram|max> <https-url>`, а `npx umbot doctor` проверяет токены, `.env` и состояние
вебхуков.

> **Нужна своя платформа?**  
> Создайте каркас адаптера командой `npx umbot add platform <Name>` — он сразу компилируется и проходит свой тест,
> а места под API платформы отмечены `TODO`. Так же создаются адаптер БД (`add db`) и middleware (`add middleware`).  
> Это позволяет интегрировать `umbot` в любую внутреннюю систему, корпоративный мессенджер или поддержать любую другую
> платформу, например WhatsApp или WeChat.

---

## 🧩 Экосистема

Отдельные npm-пакеты, которые подключаются одной строкой через `bot.use()`. Ядро остаётся лёгким: драйверы СУБД и
API сторонних платформ ставятся только тем, кому они нужны.

| Пакет                                                                    | Назначение                                                                                            |
| :----------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------- |
| [umbot-knex-adapter](https://github.com/max36895/umbot-knex-adapter)     | Реляционные БД через Knex.js: PostgreSQL, MySQL/MariaDB, SQLite, MSSQL                                |
| [umbot-ydb-adapter](https://github.com/max36895/umbot-ydb-adapter)       | YDB (Yandex Database): хранилище для навыков и ботов в Yandex Cloud Functions, таблицы создаются сами |
| [umbot-redis-adapter](https://github.com/max36895/umbot-redis-adapter)   | Redis: общее состояние пользователей и токенов медиа для нескольких экземпляров бота                  |
| [umbot-wechat-adapter](https://github.com/max36895/umbot-wechat-adapter) | WeChat Official Account (Weixin)                                                                      |
| [umbot-slack-adapter](https://github.com/max36895/umbot-slack-adapter)   | Адаптер платформы Slack                                                                               |

Полный реестр — версии, совместимость с umbot, статус conformance kit и порядок добавления своего пакета —
в [экосистеме umbot](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/ecosystem). Исходники адаптеров для Slack и
Redis и пакетов координации готовы в отдельных репозиториях и публикуются в npm отдельно от `umbot` — перед
установкой проверяйте наличие пакета в npm. Координация между репликами — тоже отдельные пакеты:
[umbot-redis-coordination](https://github.com/max36895/umbot-redis-coordination) (Redis) и
[umbot-db-coordination](https://github.com/max36895/umbot-db-coordination) (PostgreSQL/MySQL/MariaDB/SQLite через
Knex).

```bash
npm install umbot umbot-knex-adapter knex pg
```

```ts
import { Bot } from 'umbot';
import { TelegramAdapter } from 'umbot/plugins';
import { KnexAdapter } from 'umbot-knex-adapter';

const bot = new Bot()
    .use(new TelegramAdapter(process.env.TELEGRAM_TOKEN))
    .use(new KnexAdapter({ host: 'localhost', database: 'bot_db', options: { client: 'pg' } }));
```

Хотите написать свой адаптер? Технические задания с контрактами и чек-листами готовности:

- [Адаптер платформы](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/platformAdapter)
- [Адаптер базы данных](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/external-db-adapter-spec)

---

## Производительность

В замерах можно сравнить версии umbot по времени обработки и первого ответа. Таблицы содержат
параметры стенда и показывают, какие этапы вошли в замер. Для оценки задержки своего бота
измеряйте также работу обработчиков, БД и внешних API.
[Результаты замеров](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/BENCHMARKS)

## 📚 Документация

[Документация на английском](https://www.maxim-m.ru/docs/umbot/en/)

Подробная документация доступна в следующих разделах:

- [Быстрый старт](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/getting-started) - Подробное
  описание, для быстрого старта проекта
- [Подробная инструкция по созданию приложений](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/GUIDE)
- [Рецепты](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/recipes) - Готовые решения типовых задач
- [API Reference](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/api-reference) - Подробное
  описание всех классов, методов и интерфейсов
- [Поддерживаемые платформы](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/platform-integration) -
  Руководство по интеграции с различными платформами
- [Конфигурация и безопасность](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/configuration)
- [Кастомизация HTTP-клиента](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/http-client)
- [Производительность и гарантии](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/performance-and-guarantees)
- [Тестирование](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/testing)
- [Диагностика запросов](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/diagnostics)
- [История сообщений](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/message-history) и [подключение модели](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/llm)
- [Переход с других фреймворков](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/migration-from-frameworks) — Telegraf, grammY, vk-io, yandex-dialogs-sdk
- [Развертывание](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/deployment)
- [Middleware](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/middleware)
- [FAQ](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/FAQ)

### Полезные ссылки

- 📚 [Официальная документация](https://www.maxim-m.ru/docs/umbot/)
- 📢 [Telegram канал](https://t.me/joinchat/AAAAAFM8AcuniLTwBLuNsw)
- 💬 [Telegram группа](https://t.me/mm_universal_bot)
- 📦 [npm package](https://www.npmjs.com/package/umbot)
- [Создание навыка "Я никогда не"](https://www.maxim-m.ru/article/sozdanie-navyika-ya-nikogda-ne)
- [Примеры проектов](https://github.com/max36895/umbot/tree/main/examples)
- [Список изменений](https://github.com/max36895/umbot/blob/main/CHANGELOG.md)
- [Миграция с umbot 2.x на 3.0](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/migration-2x-to-3x)
- [Переход с Telegraf, grammY, vk-io, yandex-dialogs-sdk](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/migration-from-frameworks)

## 🛠 Инструменты разработчика

Создайте заготовку расширения в корне проекта. Запустите команду для нужного типа.

```bash
npx umbot add platform MyPlatform
npx umbot add db Catalog
npx umbot add middleware myMiddleware
```

CLI создаст файл расширения и тест. Инструкции по доработке и запуску есть в руководствах
по [адаптерам платформ](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/platformAdapter)
и [адаптерам БД](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/dbAdapter).
Остальные команды собраны в [справочнике CLI](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/cli/README).

Проекты, созданные CLI, требуют Node.js 24 или новее. Для самого пакета достаточно
Node.js 20.20.2.

### Визуальный редактор (Umbot Flow)

[Umbot Flow](https://flow.maxim-m.ru) — визуальный редактор для создания ботов на фреймворке umbot. Собирайте логику на
холсте, экспортируйте JSON-конфигурацию и генерируйте TypeScript-проект через CLI.

**Цепочка:**

```
Визуальный редактор → JSON-конфигурация → npx umbot create from-flow → TypeScript-проект → Ваш сервер
```

**Быстрый старт с редактором:**

1. Откройте [редактор](https://flow.maxim-m.ru) в браузере
2. Соберите логику бота на холсте
3. Откройте «Проверить и экспортировать», скачайте JSON-файл и скопируйте CLI-команду из диалога
4. Выполните её в папке со скачанным файлом. Например, для `flow.json`:
    ```bash
    npx umbot create from-flow flow.json --output ./my-bot
    ```
5. Готовый проект в папке `my-bot`; следуйте инструкциям в его README.

Имя JSON-файла зависит от названия проекта. Если оно отличается от `flow.json`, используйте имя скачанного файла.

[Описание JSON-формата](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/json-format) — полная
спецификация всех типов узлов, связей и правил генерации кода.

## 📝 Лицензия

MIT License. См. [LICENSE](./LICENSE) для деталей.

## 🤝 Поддержка

Если у вас есть вопросы или предложения:

- 📧 Email: maximco36895@yandex.ru
- 🐛 [Issues на GitHub](https://github.com/max36895/umbot/issues)
