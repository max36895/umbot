# Примеры использования umbot

В этой директории содержатся запускаемые примеры навыков и чат-ботов на фреймворке `umbot`.
Все примеры собраны в один npm-пакет: зависимости ставятся один раз, любой пример запускается командой `npm run <имя>`; `umbot-demo` — отдельный проект.

## Требования

- Node.js 20.20.2+ (как в `engines` фреймворка)
- TypeScript 5+
- Собранная библиотека `umbot`: перед установкой примеров выполните `npm run build` в корне репозитория

## Как запустить

Сначала соберите сам фреймворк в корне репозитория (примеры подключают `umbot` через `file:..`),
затем — примеры:

```bash
# в корне репозитория umbot
npm install
npm run build

# затем в папке examples
cd examples
npm install
npm run build
npm run <имя примера>
```

Например, для базового навыка: `npm run standard`.

Большинство примеров запускаются в интерактивном консольном режиме `BotTest`:
после старта вводите команды прямо в терминале. Выход — команда `exit` (или Ctrl+C).
`attachments`, `webhook`, `middleware`, `concurrency`, `testing` и `agent-bridge` не читают stdin: они
обрабатывают свой сценарий и завершаются сами. `game` тоже не читает stdin, но запускает
HTTP-сервер и работает до остановки.

## Список примеров

| Команда                   | Папка                  | Что показывает                                                                                                                                                                                                                                                     |
| ------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| —                         | `umbot-demo/`          | **Демо-проект «Кофейня-бот»**: законченный бот целиком (один код — 7 платформ). Вся логика — цепочка команд без контроллера: форма заказа, цены и итог, лояльность, `userData`, карточки, NLU, middleware, тесты. Запускается отдельно, см. `umbot-demo/README.md` |
| `npm run standard`        | `skills/standard`      | Базовый шаблон навыка: контроллер, платформы, файловая БД                                                                                                                                                                                                          |
| `npm run add-command`     | `skills/addCommand`    | Регистрацию команд: строковые слоты, RegExp, fallback                                                                                                                                                                                                              |
| `npm run add-step`        | `skills/addStep`       | Многошаговые диалоги и переходы между шагами                                                                                                                                                                                                                       |
| `npm run auth`            | `skills/auth`          | Авторизацию пользователя                                                                                                                                                                                                                                           |
| `npm run game`            | `skills/game`          | Игру с состоянием; запуск полноценного HTTP-сервера                                                                                                                                                                                                                |
| `npm run game-in-command` | `skills/gameInCommand` | Ту же игру, но вся логика описана через `addCommand`                                                                                                                                                                                                               |
| `npm run http-client`     | `skills/httpClient`    | Подмену встроенного HTTP-клиента через `appContext.httpClient`                                                                                                                                                                                                     |
| `npm run local-storage`   | `skills/localStorage`  | Работу с `userData` через локальное хранилище платформы                                                                                                                                                                                                            |
| `npm run user-app`        | `skills/UserApp`       | Собственный адаптер платформы: `setQueryData`/`getContent`, свои кнопки и карточки, локальное хранилище (`isLocalStorage`)                                                                                                                                         |
| `npm run streaming`       | `skills/streaming`     | «Печатает» и обновляемый ответ: `autoTyping`, `bot.typing(ctx)`, `bot.streaming(ctx)` с правками по темпу                                                                                                                                                          |
| `npm run addressing`      | `skills/addressing`    | Адресация 3.2: `sendTo`/`replyTo`, `IMessageRef` в `userData`, правка и удаление доставленного сообщения                                                                                                                                                           |
| `npm run form`            | `skills/form`          | Классические формы: кнопки-варианты, `umbot/validate`, пропуск, ветвление `next`, возврат `back`                                                                                                                                                                   |
| `npm run permissions`     | `skills/permissions`   | Scoped-права на команды: `beforeCommand` + `commandPermissionGuard` + `permissionMap`, отказ без выполнения обработчика                                                                                                                                            |
| `npm run form-attempts`   | `skills/form-attempts` | Предел попыток ввода в форме: `maxAttempts` у поля и формы, ветка отказа `onExhausted`                                                                                                                                                                             |
| `npm run typed-errors`    | `skills/typed-errors`  | Типизированные ошибки платформ: `BotPlatformError`, ветки по `kind`, `retryAfterMs`/`retryable`                                                                                                                                                                    |
| `npm run json-logs`       | `skills/json-logs`     | JSON-логи: `logFormat: 'json'`, построчная запись для агрегаторов с маскированием секретов                                                                                                                                                                         |
| `npm run user-db`         | `skills/userDbConnect` | Собственный адаптер базы данных: `BaseDbAdapter`, запись и чтение `userData`                                                                                                                                                                                       |
| `npm run llm-agent`       | `skills/llmAgent`      | Историю сообщений и LLM-агента: `umbot/extPlugins`, tool-цикл, mock-провайдер без сети                                                                                                                                                                             |
| `npm run agent-bridge`    | `skills/agentBridge`   | Один AI-агент для Telegram и Viber, проверка tool-цикла и изоляции истории без сети                                                                                                                                                                                |
| `npm run command-args`    | `skills/commandArgs`   | Аргументы команд: `defineCommand` — позиционные значения, числа, флаги, кавычки, `defaultValue`, `parse`/`help`                                                                                                                                                    |
| `npm run menu`            | `skills/menu`          | Меню из экранов и кнопки-действия: `defineMenu`, `defineAction`, payload кнопки, «Назад» по `parent`                                                                                                                                                               |
| `npm run i18n`            | `skills/i18n`          | Локализацию: `createI18n`, каталоги, склонения через `Intl.PluralRules`, `getLocale` и авто-перевод `ctx.text`                                                                                                                                                     |
| `npm run pipeline`        | `skills/pipeline`      | Конвейер запроса: `bot.onTurn` (4 стадии), асинхронный NLU-провайдер, `diagnostics`/`onError`/`onSlowRequest`                                                                                                                                                      |
| `npm run broadcast`       | `skills/broadcast`     | Проактивные отправки: `bot.send`, `bot.broadcast`, `bot.ephemeral` (скрытые сообщения)                                                                                                                                                                             |
| `npm run attachments`     | `skills/attachments`   | Вложения: `getAttachments` + ленивый `download` + `sendDocument` на Telegram-update с моком HTTP (без сети)                                                                                                                                                        |
| `npm run webhook`         | `skills/webhook`       | Serverless-вебхук: `bot.webhookEvent` возвращает HTTP-ответ без собственного сервера                                                                                                                                                                               |
| `npm run navigation`      | `skills/navigation`    | Пагинация каталога: `Navigation`, «Дальше»/«Назад», «2 страница», выбор элемента, состояние страницы в `userData`                                                                                                                                                  |
| `npm run middleware`      | `skills/middleware`    | Production-middleware: `authGuard`, `maintenance`, `ipFilter`, `requestId` на `webhookEvent` (с явным IP)                                                                                                                                                          |
| `npm run retry`           | `skills/retry`         | Повторы исходящих: `outboundRetry`, 429 + `Retry-After`, исчерпание `maxAttempts`                                                                                                                                                                                  |
| `npm run concurrency`     | `skills/concurrency`   | Очередь разговора: `turnConcurrency` (`wait`/`serial`/`drop`/`latest`) и `conversationKey`                                                                                                                                                                         |
| `npm run testing`         | `skills/testing`       | Тестовые утилиты: `replayConversation`, `runAdapterConformance`, `BotTest.simulate` с `captureOutgoing`                                                                                                                                                            |

Папка `skills/json` содержит файл `UsersData.json` — пример структуры данных, которые
`FileAdapter` сохраняет для пользователей. Сам по себе пример не запускается.

> Не всё воспроизводится без реальных токенов и сети: `Preload` (загрузка медиа на серверы
> платформ), long polling (`startPolling`) и TTS/SpeechKit требуют настоящих API — их
> сценарии описаны в документации. Внешний smoke против живых платформ — `live-test/`;
> `runAdapterConformance` проверяет контракт адаптера офлайн (пример `testing`).

> Пример `game` запускает HTTP-сервер на `localhost:3000`. Чтобы подключить к нему
> реальную платформу, потребуется публичный URL (например, через nginx или туннель).

## Структура

- `config/` — общие конфигурации, которые переиспользуются примерами;
- `skills/` — исходники примеров, по одной папке на пример;
- `umbot-demo/` — самостоятельный демо-проект со своим `package.json`, тестами и README (не входит в сборку `npm run build` этого пакета);
- `data/` — создаётся автоматически при первом сохранении: `FileAdapter` хранит там `UsersData.json` и кэш токенов изображений/звуков (в `.gitignore`);
- `logs/` — логи ошибок, если они возникнут при запуске (в `.gitignore`).

Каждый пример содержит README с описанием того, что он демонстрирует.

## Как перенести пример в свой проект

1. Скопируйте папку примера и нужные файлы из `config/` в свой проект.
2. Установите фреймворк: `npm install umbot`.
3. Поправьте пути до конфигов — это поля `json` и `error_log` в скопированных файлах из
   `examples/config/` (например, `skillDefaultConfig.ts`) — и запустите: `bot.test()` для
   разработки или `bot.start()` для продакшена.
