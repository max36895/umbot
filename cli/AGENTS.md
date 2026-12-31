# CLI — AGENTS.md

> Инструкции для AI-агента, работающего с CLI генератором umbot-проектов.

## Что делает CLI

CLI берёт `flow.json` (экспорт из visual editor) и генерирует готовый TypeScript-проект umbot. Считай CLI
production-поверхностью продукта: ошибка в шаблоне или генераторе сразу становится ошибкой в пользовательском проекте.

**Команда:**

```bash
npx umbot create from-flow flow.json --output ./my-bot
```

**Результат:**

```
my-bot/
├── src/
│   ├── index.ts    # Готовый код бота
│   └── utils.ts    # Вспомогательные функции setText/setTTS
├── scripts/
│   └── bundle.js   # Бандл dist/index.js; для --usecloud ещё bundle-cloud.js и deploy.js
├── package.json
├── tsconfig.json
├── README.md
├── .env
└── .gitignore
```

## Файлы

| Файл                                | Назначение                                                                                                                                              |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `flowGenerator.js`                  | Основной генератор `from-flow`. Читает JSON, генерирует `src/index.ts`, `src/utils.ts`, `package.json`, `tsconfig.json`.                                |
| `umbot.js`                          | Точка входа CLI: разбор `argv`, чтение конфиг-JSON. В JSDoc-шапке — ручной `@version`.                                                                  |
| `controllers/ConsoleController.js`  | Диспетчер всех команд и текст справки (`infoText`). Меняешь команду или флаг — правь справку.                                                           |
| `controllers/CreateController.js`   | Шаблонный `create`: генерация проекта из `template/`, Dockerfile, файл деплоя.                                                                          |
| `controllers/WebhookController.js`  | Команда `webhook`: регистрирует вебхук Telegram/MAX с секретом и пишет секрет в `.env` только после успеха.                                             |
| `controllers/DoctorController.js`   | Команда `doctor`: Node.js, umbot в node_modules, `.env`/`.gitignore`, токены платформ по API, состояние вебхуков. Токены не выводит, код 1 при ошибках. |
| `controllers/ScaffoldController.js` | Команды `add platform\|db\|middleware <name>`: каркас модуля и теста на `node:test` из `template/scaffold/` в `src/` проекта.                           |
| `utils.js`                          | Файловые хелперы CLI, общий парсер `.env`, санитизация вывода.                                                                                          |
| `template/`                         | Шаблоны генерируемого проекта: восемь вариантов `index*.ts.text`, `package.json.text` (ручной пин версии `umbot`), `tsconfig.json`, `gitignore.text`, `scripts/bundle.js.text` (общий скрипт бандла для `create` и `from-flow`).   |

`template/scaffold/platform.ts.text` — рабочий каркас с TODO и закомментированными примерами
опциональных возможностей: вложения через `makeAttachment`, `sendEphemeral`, `handleIngress`
(form-urlencoded/challenge) и адресация сообщений. Примеры не компилируются, пока их не
раскомментировали; тест `scaffoldController` проверяет их наличие, а примеры адресации
также компилирует после раскомментирования.

`template/scaffold/db.ts.text` использует `insertFailed()` при неверном ключе вставки.
Сгенерированный тест проверяет, что `save()` обрабатывает конкурентную вставку.

Тесты: каталог `tests/cli/` (Jest) — `flowGenerator`, `flowGeneratorUserScenario`, `flowUtilsIsEqual`,
`createController`, `consoleController`, `deploySanitize`, `webhookController`, `doctorController`, `scaffoldController`. При изменении генератора или шаблонов добавляй проверку
именно того кода/файла, который получит пользователь.

Воркфлоу правок в `cli/` (что проверить, что обновить, чем верифицировать) — скилл `umbot-cli-change`.
Этот файл описывает устройство генератора и обновляется вместе с ним: новая функция, новое правило генерации или
закрытый баг фиксируются здесь в том же изменении (корневой AGENTS.md, раздел 6).

## Архитектура генератора

### Ключевые функции

| Функция                                        | Назначение                                                                                                                                                         |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `escapeStr(s)`                                 | Экранирует строки (кавычки, бэктики, $, переносы).                                                                                                                 |
| `isValidJSIdentifier(name)`                    | Проверяет, является ли строка валидным JS-идентификатором.                                                                                                         |
| `userDataAccess(name)`                         | Безопасное обращение к userData: `ctrl.userData.x` или `ctrl.userData['x']`.                                                                                       |
| `textExpr(text, options?)`                     | `{{var}}` → `` `${ctrl.userData.var}` ``; `options.env` — `{{env.NAME}}` → `env('NAME')` (только http_request, имя проверяется на пространство `HTTP_*`), `options.encodeVars` — `encodeURIComponent` (URL). |
| `extractHttpSecrets(doc)`                      | До генерации переносит секреты http_request (заголовки, параметры URL, ключи JSON-тела) в `.env` как `HTTP_*`, в doc — `{{env.HTTP_*}}`.                           |
| `splitHttpUrl(url)`                           | Находит и проверяет явный HTTP(S)-адрес сервера (`http(s)://…` или `{{env.NAME}}`), возвращает его части; `null` — ошибка `validate` (SSRF). |
| `httpHeadersExpr(headers)`                     | Литерал заголовков с шаблонами значений.                                                                                                                           |
| `collectVarNames(doc)`                         | Собирает имена переменных из всех узлов.                                                                                                                           |
| `parseArithmeticExpression(expr, varNames)`    | Разбирает ограниченную арифметику flow без исполнения произвольного кода.                                                                                          |
| `generateActionFunc(block, varNames, indent)`  | Генерирует код действия (set_variable, random_number, http_request).                                                                                               |
| `generateConditionFunc(cond, ...)`             | Генерирует `if/else` из условия (7 параметров).                                                                                                                    |
| `slotLiteral(slot, isPattern)`                 | Литерал слота команды: строковый слот — в нижнем регистре, слот-регулярка — как есть.                                                                              |
| `generateButtonCode(buttons, indent, shuffle)` | Генерирует `addBtn()` / `addLink()`.                                                                                                                               |
| `generateCardCode(card, indent)`               | Генерирует `card.addImage()`; кнопка с `type: "link"` сохраняет `url`.                                                                                             |
| `generateBlockFunc(block, ...)`                | Генерирует функцию `__name(ctrl)` из блока (5 параметров).                                                                                                         |
| `findNextNonBlockNode(doc, fromId)`            | Ищет следующий command/step в цепочке без лимита 20 (защита от циклов — множество посещённых узлов).                                                              |
| `platformAdapterNames(platforms)`              | Имена адаптеров только по собственным ключам `PLATFORM_ADAPTERS` (без `__proto__`), без повторов.                                                                  |
| `generateIndexTs(doc)`                         | Главная функция. Генерирует полный `src/index.ts`.                                                                                                                 |
| `generateUtils(options?)`                      | Генерирует `src/utils.ts` с setText/setTTS/fetchWithTimeout; `needsEnv` — хелпер `env()` поверх `loadEnvFile`.                                                     |
| `generatePackageJson(doc, useCloud)`           | Генерирует `package.json`. В cloud-режиме добавляет esbuild, `build:cloud` и `deploy`.                                                                             |
| `generateTsConfig()`                           | Генерирует `tsconfig.json`.                                                                                                                                        |
| `generateFromFlow(flowJsonPath, outputPath)`   | Точка входа: читает JSON, валидирует, вызывает все генераторы, записывает файлы.                                                                                      |
| `validateFlowDocument(doc)`                    | Единая проверка схемы и типов вложенных полей; её же использует `generateFromFlow` до создания каталога.                                                            |
| `mergeEnvFile(envPath, entries)` (`utils.js`)  | Дописывает переменные в `.env`, заполняет пустые значения, не затирая непустые; общий для `create` и `from-flow`.                                                   |

### Поток генерации

```
generateFromFlow(jsonPath, outputPath)
├── Читает и валидирует JSON
├── collectVarNames(doc)           → список имён переменных
├── connectedBlocks                → найти связанные блоки
├── generateIndexTs(doc)           → src/index.ts
│   ├── Импорты                   → Bot, platforms, adapter, rand, Text, setText/setTTS
│   ├── bot.setAppConfig()        → env, isLocalStorage, db (Mongo) — обязательно до bot.use()
│   ├── bot.use(fullPlatforms)    → платформы (init видит готовый appConfig)
│   ├── bot.use(Adapter())        → адаптер БД
│   ├── bot.setPlatformParams()   → welcome, help, fallback
│   ├── generateBlockFunc()       → функции __name(ctrl) для standalone блоков
│   ├── Commands                  → bot.addCommand()
│   │   ├── generateActionFunc()  → инлайн действия
│   │   ├── generateConditionFunc() → инлайн условия (с поддержкой thisIntentName для step/command)
│   │   ├── generateButtonCode()  → кнопки
│   │   ├── generateCardCode()    → карточки
│   │   └── findNextNonBlockNode() → thisIntentName
│   ├── Steps                     → bot.addStep()
│   │   └── (аналогично commands)
│   └── Fallback                  → bot.addCommand(FALLBACK_COMMAND, ...)
├── generateUtils()               → src/utils.ts
├── generatePackageJson(doc, useCloud) → package.json
└── generateTsConfig()            → tsconfig.json
```

### Правила генерации

Cloud-режим `from-flow --usecloud` оставляет обычную сборку `tsc` и дополнительно
генерирует `scripts/bundle-cloud.js`. `npm run deploy` запускает `build:cloud` и передаёт
в yc CLI отдельную staging-папку с `dist/cloud/index.js` и npm-манифестами.
Путь entrypoint общий для скрипта и справочного YAML. `mongodb` и нативный `re2` остаются
внешними зависимостями. Стенд `compare:vk:cloud` вызывает сгенерированный сборочный скрипт.

Обычные проекты бандлятся по умолчанию: `npm run build` = `tsc && node ./scripts/bundle.js`,
после сборки `dist/index.js` — один файл (код бота + umbot). Шаблон скрипта общий для
обоих путей генерации — `cli/template/scripts/bundle.js.text`, его читает и `flowGenerator`
(`generateBundleScript`), и шаблонный `create`. Раннтайм-ссылки (`pm2`, Dockerfile `CMD`,
`main`) остаются на `dist/index.js` — бандл подменяет tsc-выход через rename, поэтому
старые проекты без скрипта бандла продолжают собираться как раньше.

1. **Блоки** (action/condition/response) → переиспользуемые функции `__name(ctrl)`.
2. **Команды** вызывают функции блоков, затем навигируют.
3. **Шаги** сохраняют ввод, вызывают функции, навигируют.
4. **Навигация** — `thisIntentName` указывает ТОЛЬКО на command/step.
5. **Условия** — генерируют `if/else` с inline-кодом или вызовом функций.
6. **Branch → step/command** — генерируется `ctrl.thisIntentName = 'name'` (а не `__name(ctrl)`).
7. **Branch → response/action/condition** — генерируется `__name(ctrl)`.
8. **Переменные** — `{{name}}` → `` `${ctrl.userData.name}` `` (template literal).
9. **Текст** — экранирование `` ` `` и `$` перед оборачиванием в template literal.
10. **set_variable** — поддерживает текст, `{{var}}`, системные значения и ограниченную арифметику; произвольный JavaScript остаётся текстом.
11. **Арифметика** — допускает только числа, известные переменные, скобки и операции `+`, `-`, `*`, `/`, `%`; переменные приводятся через `Number()`.
12. **HTTP** — generated code использует `fetchWithTimeout`. Таймаут покрывает ответ целиком,
    распакованное тело ограничено 5 МиБ, ответы 3xx возвращаются без перехода.
13. **JSON body** — переменные `{{var}}` внутри JSON body нельзя подставлять через `JSON.parse(template)`: значения
    пользователя должны безопасно сериализоваться через объект и `JSON.stringify`.
14. **Secrets** — реальные токены из `flow.json` нельзя писать в `serverless.yml`, `package.json`, исходники или README.
    В commit-prone файлах используй ссылки на env-переменные. Секреты http_request (в том числе в URL, который
    попадает и в JSDoc-комментарий действия) выносит `extractHttpSecrets` — до генерации любого файла.
    `{{env.NAME}}` раскрывается только в полях http_request, в текстах ответа — никогда.
15. **URL http_request** — `splitHttpUrl` выделяет и проверяет явный HTTP(S)-адрес сервера.
    Переменные сценария после него кодируются `encodeURIComponent`. Адрес с `{{env.NAME}}`
    передаётся в `fetchWithTimeout` отдельно от остатка URL и проверяется после подстановки.
16. **Output safety** — генератор не должен молча перезаписывать непустую папку. Перезапись разрешена только через
    явный `--force`/`options.force` и должна быть покрыта тестом. Обычный `create` выполняет запись
    или слияние `.env` внутри `CreateController.init`, пока доступны резервные копии.
17. **Docker** — production Docker template должен собирать TypeScript с devDependencies в builder-stage, а runtime
    stage оставлять production-only.
18. **Слоты** — `validateSlots` проверяет регулярные выражения с флагами `ium`, как рантайм.
    Обычные строковые слоты команд и welcome генерируются в нижнем регистре (`slotLiteral`): `userCommand`
    фреймворка уже в нижнем. Слоты-регулярки (`isPattern`) регистр не меняют — `\D` ≠ `\d`.
19. **Каркасы `add platform|db|middleware`** — шаблоны `template/scaffold/*.text` с подстановками `{{Name}}`,
    `{{name}}`, `{{platformName}}`, `{{ENV_NAME}}`. Сгенерированный каркас обязан компилироваться с tsconfig шаблона
    `create` и проходить свой тест сразу после генерации — `scaffoldController.test.ts` собирает его против dist/ и
    запускает `node --test`. Меняется контракт `BasePlatformAdapter`/`BaseDbAdapter`/middleware — правь шаблон.
    `src/index.ts` пользователя CLI не трогает, пара файлов пишется целиком или не пишется (без `--force`).
    В тестах каркаса нельзя использовать `@internal`-API (`getBotController()`): его нет в `.d.ts` пакета.
    Каркас `add db` содержит заготовку `ensureSchema` (для памяти — no-op) и тест на повторный вызов и вызов с
    частью таблиц: для SQL-адаптера метод обязателен, а базовый no-op возвращает `true`, поэтому его отсутствие
    ничем не выдавало себя до первого запроса к SQL-базе. Наличие метода в генерате проверяет `scaffoldController`
    (одни тесты каркаса его не заметят). Комментарий `connect()` в каркасе описывает ленивое подключение — первый
    запрос после запуска или `bot.connect()`, — а не «при старте»: `bot.start()` базу не подключает.
    Каркас платформы показывает служебное событие (`message_edited`) через
    `platformOptions.eventHandlersOnly` и проверяет, что без обработчика команды не запускаются.
    Неизвестное событие подтверждается `sendInInit = 'ok'` до middleware и команд (как в
    Telegram/VK), чтобы не запускались `addEvent('message')`, шаги и fallback. Импорт middleware в
    тесте идёт под алиасом (`middlewareUnderTest`), а базовые классы в каркасах платформы/БД —
    под алиасом (`PlatformAdapterBase`/`DbAdapterBase`): имена `test`, `assert`, `createBot`,
    `reply`, `base-platform`, `base` не должны давать дублей идентификаторов.
20. **Бандл-скрипты без `keepNames`.** esbuild с `keepNames` превращает восстановление имён в
    per-instance `__name(this, ...)` и `__name(стрелки)` в конструкторах и class-field'ах —
    `Object.defineProperty` на каждый создаваемый объект в пути запроса: замер на обработке
    VK-запроса дал −40…−60%. Без keepNames esbuild переименовывает коллизирующие символы
    scope-hoisting'а (`.name` → `_Text`, `mkdir2`…) — это косметика в стектрейсах и
    диагностике адаптеров (`constructor.name`), менять её пер-instance ценой дорог не стоит.
    Тесты ассертят отсутствие `keepNames` в сгенерированных бандл-скриптах.
21. **Стартовые адреса в index-шаблонах.** Каждый шаблон `index*.ts.text` передаёт host и port из
    параметров `create` (`{{hostname}}`/`{{port}}`, по умолчанию `0.0.0.0`/`3000`) — и в
    `bot.start(...)`, и в `run(config, mode, host, port)` для `mode: 'build'`. Иначе контейнер
    слушал бы `localhost:3000` в обход `--port`/`EXPOSE`, и опубликованный порт был бы недоступен.
    Тест — `tests/cli/createController.test.ts`, «режим build передаёт hostname и порт в run()».
22. **Облачный allowlist.** `scripts/deploy.js` передаёт в `--environment` только имена, которые
    читает приложение: `KNOWN_ENV_NAMES` (`cli/envTemplate.js`), токены выбранных/custom-платформ,
    `HTTP_*` и `platformEntries`. Весь `.env` передавать нельзя. Пользовательское имя добавляется
    в `extraEnv` сгенерированного скрипта; `serverless.yml` перечисляет тот же набор. Тесты —
    `deploySanitize.test.ts`, сторонний ключ пропущен с предупреждением.
    **Пространство env сценария.** `validate` пропускает `{{env.NAME}}` только с префиксом `HTTP_`
    в верхнем регистре и отклоняет зарезервированные хостовые имена (`HTTP_PROXY`, `HTTP_HOST`,
    `HTTP_AUTHORIZATION`, `HTTP_COOKIE` и т.п.), включая ссылки внутри JSON-строк `headers`/`body`
    (проверяются после `JSON.parse`, как при генерации). Сгенерированный `env()` читает только имена
    из `flow.json` (`isScenarioEnvName`) и сначала непустое значение из `.env`, затем `process.env`.
23. **Запись проектных файлов проверяет границу каталога.** `utils.writeProjectFile`/`ensureDir`
    и публикация каркаса используют `lstat` (симлинк,
    включая висячий) и `realpath` ближайшего существующего пути: запись не должна уходить из проекта
    через junction/symlink. `Dockerfile` и `.dockerignore` проверяются оба до первой записи. Prettier
    запускается по списку сгенерированных файлов, а не по каталогу: `create --force` не переформатирует
    пользовательский код. `writeEnvSecure` дополнительно открывает файл с `O_NOFOLLOW` (POSIX).
24. **`.env` в `.gitignore`.** `isEnvIgnored(envPath, cwd)` проверяет фактический env-файл
    (`--env config/.env.local` проверяется по пути `config/.env.local`). Для вложенного файла
    `git check-ignore` запускается из ближайшего репозитория в пределах проекта. Без git —
    консервативный разбор локального `.gitignore`: `.env.*` НЕ покрывает `.env`, negation учитывается.
25. **Имя каталога и идентификаторы.** `create my-app` сохраняет дефис в каталоге, пакете
    `package.json` и Docker-образе (`my-app`), а TS-идентификаторы и файлы используют `_`
    (`my_appConfig.ts`, `My_appController.ts`, имя с цифры — `_2025bot`); каталог при этом остаётся
    `2025bot`. `params.path` перекрывает имя каталога. При `add deploy` существующий
    `package.json` сохраняет прежний разделитель: имя с `_` не превращается в `-`.

`checkUnsafeVarRefs` проверяет узлы, приветствие и помощь из настроек, если их тексты используются как шаблоны. Для `textExpr` ключ с точкой сначала ищется целиком, затем `readPath` читает собственные поля JSON без доступа к прототипу. `env.NAME` остаётся отдельной формой для HTTP. Условия в узлах и в массиве проверяет общий `validateCondition`. Параметры и конфигурацию проекта вставляйте после обработки шаблона, чтобы не менять пользовательские литералы.

### Исправленные баги

- `create` отклоняет имя из пробелов до нормализации пути. При `isEnv` ключ SpeechKit из
  `params.speech_kit_token` и `config.tokens` (Telegram, VK, MAX) переносится в общий
  `SPEECH_KIT_TOKEN`. При переносе проверяем тип строки, отсутствие переводов строк и нулевых байтов. Разные значения несовместимы. В исходники ключ не записывается.
- `webhook` не выводит ошибочный URL. Шаблон `.dockerignore` исключает также `.env.*` и `.ENV.*`.

- **`add docker` и `add deploy`** передают `cwd` в запись шаблонов: у отдельной команды нет
  `CreateController.init()`. Оба пути Docker проверяются до записи. Тест в `createController.test.ts`
  запускает реальные команды из временного каталога.
- **Перезапись `.env` атомарна.** `prepareEnvUpdate` записывает и синхронизирует файл с правами 0600 во временном
  каталоге с собственным `.gitignore`, затем заменяет исходный файл. `webhook` готовит файл до вызова API и
  заменяет `.env` после подтверждения. Если за это время содержимое изменилось, команда сообщает о конфликте.
- **Каркас `add` готовит оба файла до записи.** Новые файлы публикуются с `COPYFILE_EXCL`. При `--force` команда
  сохраняет резервные копии заменяемых файлов. Если вторая запись не удалась, первая откатывается. Если файловая
  система отклонила откат, команда сообщает путь к сохранённым копиям.

- **FileAdapter в `from-flow --usecloud`** — при явном `file` и при отсутствии `database`
  генерация завершается с предупреждением после записи файлов, комментарием перед адаптером
  в `src/index.ts` и пояснением в README проекта. Для сохранения состояния между экземплярами
  функции нужна внешняя БД; автоматической замены адаптера нет.

- **`platforms` из flow.json без валидации** — `["__proto__"]` давал
  `import { [object Object] }`, `["telegram","telegram"]` повторный `bot.use`, строка
  `"max_app"` молча превращалась в `['telegram']`. `validateFlowSchema` проверяет
  массив/известные имена (`FLOW_PLATFORMS`)/дубликаты, генерация использует
  `platformAdapterNames` с `Object.hasOwn`. Тесты — `flowGenerator.test.ts`, «platforms: …».
- **`welcome.buttons` не массив** — `validate` отвечал «валиден», генерация падала
  `.filter is not a function`. Валидатор проверяет типы `welcome`/`welcome.text`/
  `welcome.buttons`/`helpText`, генератор — повторно `Array.isArray`.
- **`create` без имени проекта** — `create --minimal` создавал каталог `__minimal`
  с кодом 0: флаг на месте имени. `arg` начинающийся с `--` даёт usage error (код 1).
  Тест — `consoleController.test.ts`, дочерний процесс `umbot.js`.
- **Шаблоны `create`: env после платформ** — `bot.use()` вызывал init адаптеров до
  `setAppConfig`, и MAX webhook secret/токены из конфига не попадали в init. Во всех
  `index*.ts.text` конфигурация и параметры загружаются до `bot.use()`. Тест —
  `createController.test.ts`, «шаблон загружает конфигурацию (env) до подключения платформ».

- **`from-flow`: конфигурация после `bot.use()`** — та же ошибка, что в шаблонах `create`: init адаптера
  (токены, webhook-секрет MAX/Маруси) видел пустой `appConfig`, а `.env` подхватывался позже. Теперь
  `setAppConfig` генерируется до `bot.use()`; для Mongo в нём же задаётся `db` — иначе
  `DB_USER`/`DB_PASSWORD` из `.env` не мержатся в `appConfig.db` (`#applyEnvDbConfig` требует готовый
  `db`). Тест — `flowGenerator.test.ts`, «загружает конфигурацию до bot.use()».

- **Скрытая видимость в каркасе платформы** — `sendEphemeral` нельзя реализовывать через обычный `send`:
  при групповом адресе он отправит публичное сообщение. Каркас описывает требование native API, но
  не объявляет capability без её реализации. Тест `scaffoldController` запрещает такой fallback.
- **Импорт `IAttachment` в каркасе адаптера** — пример вложений импортировал тип из `umbot`, где его нет
  (`IAttachment` живёт в `umbot/plugins`), и не компилировался после раскомментирования. Тест
  `scaffoldController` проверяет правильный модуль импорта.
- **Коллизии имён в каркасах `add`** — `add middleware test|assert|createBot|reply` давал
  `import { test }` из `node:test` и из сгенерированного модуля (TS2300), а `add platform base-platform`
  / `add db base` — класс с именем импортируемого базового класса. Импорты модуля и базовых классов
  переведены на алиасы; тесты `scaffoldController` генерируют эти имена и запускают их `node:test`.
- **Неизвестное событие в каркасе платформы** — `skipAutoReply` подавлял только отправку, но
  конвейер всё равно запускался (обработчик `addEvent('message')`, команды, fallback). Теперь
  событие подтверждается `sendInInit = 'ok'` до middleware и логики, как в Telegram/VK.

- **Пустой `.gitignore` из npm-пакета** — npm никогда не публикует файлы с именем `.gitignore` (и `.npmrc`, `.npmignore`),
  поэтому шаблон называется `template/gitignore.text`. Без шаблона `create` и `from-flow` падают с ошибкой, а не пишут
  пустой файл. Тест в `flowGenerator.test.ts` («Шаблоны в npm-пакете») запрещает такие имена в `cli/template`.
- **`.env` в `create`** — конфиг проекта читает `.env` всегда (`env: './.env'`), иначе секрет от `umbot webhook`
  не подхватывался. `.env` создаётся из общего шаблона `ENV_TEMPLATE` (`cli/envTemplate.js`) с пустыми значениями:
  заглушка вроде `VK_SECRET_KEY=your-vk-secret-key` стала бы настоящим секретом и отклоняла все запросы VK.
  Существующий `.env` не перезаписывается: отсутствующие переменные дописываются, пустые
  значения (`TELEGRAM_TOKEN=`) заполняются значением из JSON, непустые остаются. `isEnv` отвечает
  только за перенос значений из JSON-конфига.
- **textExpr** — экранирование `` ` `` и `${` в шаблонных литералах.
- **set_variable** — выражения разбираются ограниченным парсером, поэтому значения flow не могут внедрить произвольный TypeScript.
- **HTTP headers** — передаются в fetch через fetchOpts.
- **HTTP timeout** — generated HTTP использует `fetchWithTimeout`.
- **HTTP body** — JSON body с `{{var}}` сериализуется безопасно без `JSON.parse(template)`.
- **Секреты http_request в исходнике** — `Authorization`, `api_key` и т.п. из flow.json писались открытым текстом в
  `src/index.ts` (и URL с ключом — в комментарий действия). Теперь они уходят в `.env` (`extractHttpSecrets`).
- **URL http_request без подстановок** — `{{var}}` в адресе вставлялся литералом. Теперь подставляется с
  `encodeURIComponent`, а переменная в адресе сервера отклоняется `validate`.
- **URL с фрагментом без query** — для адреса вида `https://host/path#frag` (есть `#`, нет `?`) переписывание
  секретов вычисляло префикс как `slice(0, queryStart + 1)` = `slice(0, 0)` и выбрасывало схему, хост и путь —
  в генерат уходил относительный `#frag`, запрос падал. Префикс при отсутствии query берётся до `hashIndex`.
  Тест «секрет во фрагменте URL без query» ассертит полный URL в `fetchWithTimeout`.
- **serverless.yml** — хранит ссылки вида `${env:TOKEN_NAME}`, а не значения токенов.
- **outputPath** — непустая папка защищена от случайной перезаписи без `force`.
- **outputPath из имени файла** — `basename('...json', '.json')` давал `..`, и проект писался в родительский
  каталог. Авто-имя строит `getDefaultOutputDir`: `.`/`..`/пустое заменяются на `my-bot`; явный `--output`
  не ограничивается.
- **Dockerfile** — builder устанавливает devDependencies перед `npm run build`.
- **isNotEmpty** — добавлен case в switch.
- **needsText** — убрана проверка кнопок, проверяет только isSay\*/isUrl.
- **setTTS** — условный импорт через needsTTS.
- **helpText** — берётся из doc.helpText.text, fallback как запас.
- **branch → step/command** — генерируется thisIntentName вместо несуществующей функции.
- **deploy.js SyntaxError** — escape-последовательности регулярок в template literal `deployScript` были одинарными
  (`\r`, `\u0000`): в генерате получался настоящий перевод строки внутри регулярки, и `npm run deploy` падал сразу.
  В шаблоне генерата обратные слеши пишутся двойными; тест `deploySanitize` исполняет сгенерированный скрипт
  с заглушкой `yc`.
- **Единый разбор значений** — `src/utils/envValue.js` используется в рантайме и через сборку `dist` в webhook/doctor; `cli/utils.js` загружает его через `loadParseEnvValue()` (из `dist`, в исходниках — из `src`).
  `from-flow` встраивает ту же функцию в автономный deploy.js. Она не должна ссылаться на внешние переменные.
- **deploy.js и .env** — значения разбираются как в `loadEnvFile` фреймворка (инлайн-комментарий « #», кавычки,
  пустые значения); на Windows команда передаётся одной строкой (массив аргументов с `shell: true` — DEP0190).
- **serverless.yml** — убран блок `secrets`, которого деплой не использует; вместо него — комментарий про Lockbox.
- **fetchWithTimeout** — таймаут покрывает и чтение тела ответа (раньше снимался после заголовков).
- **HTTP в проектах из flow.json** — `splitHttpUrl` проверяет явный HTTP(S)-адрес сервера или `{{env.NAME}}`
  и не печатает URL в сообщении `validate`; сгенерированный `fetchWithTimeout` возвращает 3xx без перехода,
  ограничивает распакованное тело 5 МиБ и проверяет адрес из `HTTP_*` отдельно от пути сценария.
  Тесты — `flowGenerator.test.ts`, `fetchWithTimeout.test.ts`.
- **Cloud handler** — передаёт IP клиента (`event.requestContext.identity.sourceIp`) в `webhookEvent` для `ipFilter`,
  `method`/`url` (из `httpMethod`, `path` и `queryStringParameters`) для ingress и декодирует тело при
  `isBase64Encoded` в `Buffer` (HMAC считается от исходных байтов). Заголовки `result.headers` (challenge)
  возвращаются вызывающему коду; `Content-Type` по умолчанию — JSON, только если ingress его не задал.
- **mode** — без поля `mode` генерируется `strict_prod`; `setAppMode` стоит сразу после `new Bot()`, до регистрации
  команд (strict_prod проверяет регулярки при регистрации). В шаблонах `create` — тот же порядок.
- **Dockerfile** — каталоги `/app/json` и `/app/logs` создаются и отдаются пользователю `umbot` до `USER`.
- **`validate` и JSON-конфиг `create`** — `umbot.js` читал любой второй аргумент `*.json` как конфиг `create`:
  `validate flow.json` без `name` падал с «Проект не создан», битый JSON не доходил до валидатора. Конфиг читается
  только для `create`; тест запускает `umbot.js validate` дочерним процессом.
- **Поля-массивы узла** — `validateFlowSchema` проверяет, что `actions`, `conditions`, `buttons`, `slots` — массивы
  (элементы первых трёх — объекты): иначе `validate` отвечал «валиден», а генерация падала с «is not iterable».
- **HTTP headers + body** — свои `headers` заменяли `Content-Type: application/json`, и тело уходило как
  `text/plain`. Теперь `Content-Type` добавляется, если в `headers` нет своего (без учёта регистра). `headers`
  принимаются JSON-строкой или объектом (`parseHttpHeaders`), некорректные пропускаются с предупреждением.
- **Каркас `add db`: «не найдено» с `error`** — `_select` шаблона возвращал на пустой выборке
  `{ status: false, error }`, и ядро принимало это за сбой БД: `userData` новых пользователей не сохранялся. Пустая
  выборка — `{ status: false }` без `error`; тест каркаса проверяет `res.error === undefined`.
- **Регистр слотов** — слот «Погода» из редактора генерировался как есть и не совпадал ни с одной репликой
  (`userCommand` в нижнем регистре). Строковые слоты приводятся к нижнему регистру, регулярки — нет.
- **`mode` из flow.json игнорируется** — поле `mode` недоверенного flow.json понижало режим
  сгенерированного бота (`"mode": "dev"` отключало ReDoS-валидацию слотов). Генерируется всегда
  `bot.setAppMode('strict_prod')`; при наличии поля печатается предупреждение. Аудит 3.1.7.
- **extractHttpSecrets: фрагмент URL и секретные значения с `{{…}}`** — секрет после `#` не сканировался
  (запрос к API всё равно содержит фрагмент), а значение секрета с подстановкой `{{var}}` не выносится
  в `.env` осознанно (подстановка фиксировалась бы литералом), но теперь предупреждает, что значение
  останется в `src/index.ts` открытым текстом. Секрет в пути URL без имени поля распознать нельзя —
  задокументировано в json-format.md. Аудит 3.1.7.
- **Own-check lookup-таблиц** — `SYSTEM_VARS`, `PLATFORM_TOKEN_ENV_NAMES`, `PLATFORM_README`
  (`flowGenerator.js`/`envTemplate.js`) и `PLATFORMS` (`WebhookController.js`) читались без
  `Object.hasOwn`: ключ `__proto__` из flow.json проходил как «системная
  переменная»/«известная платформа», вставлял `[object Object]` в исполняемый код (сломанная компиляция)
  или писал мусор в `.env`. Аудит 3.1.7.
- **Валидация полей ответа и подстановок** — `response.buttons` строкой и `response.card.images: [null]`
  проходили `validate` и роняли генерацию с TypeError; подстановка `{{__proto__}}` флагуется валидатором,
  и генерация по невалидному flow блокируется. Аудит 3.1.7.
- **Итеративный DFS и кэш обхода блоков** — проверка циклов падала RangeError на цепочке из десятков
  тысяч блоков (рекурсия заменена явным стеком); `blockNeedsAsync`/`findOutgoingBlocks` кэшируются по
  объекту doc (WeakMap) — сценарий из 2000 блоков генерировался минуты из-за квадратичных обходов. Аудит 3.1.7.
- **Секреты в выводе CLI** — сообщения ошибок `umbot webhook` маскируют токен (как doctor); сообщение
  валидации адреса сервера в `validate` не печатает URL и его query (сообщение уходит в терминал до
  extractHttpSecrets); `doc.name` в README вычищается от переводов строк и разметки
  (Markdown-инъекция). Аудит 3.1.7.
- **.env с секретом** — подготовленный файл пишется с правами 0600, и команда
  `webhook` предупреждает, если `.env` не покрыт `.gitignore` (проверка перенесена в `cli/utils.js`).
  Имя переменной в сгенерированном `scripts/deploy.js` валидируется наравне со значением: `%VAR%` в имени
  раскрывался cmd.exe в командной строке yc. Аудит 3.1.7.
- **Пути генерации и симлинки.** `isDir` и `isFile` проверяют цель ссылки, чтобы действовало
  требование `--force` для непустой папки. О `params.path` вне текущего каталога CLI предупреждает
  до записи файлов. Запись идёт через `writeProjectFile`/`ensureDir`: висячая `.env`-ссылка и junction
  `src` наружу отклоняются до создания файлов; `Dockerfile`/`.dockerignore` проверяются парой;
  prettier получает только список сгенерированных файлов.
- **`.env` в `.gitignore`.** `.env.*` больше не считается правилом для `.env`: в своём репозитории
  решение принимает `git check-ignore`, без git — разбор с учётом negation. `doctor` экранирует
  управляющие символы и маскирует секреты в query webhook-URL; `webhook` предупреждает о непокрытом
  `.env` до записи секрета.
- **Облачный `.env`.** `deploy.js` передаёт allowlist (`cli/envTemplate.js` + токены + `HTTP_*`),
  а не весь `.env`; сторонние ключи не попадают в версию функции, для своих есть `extraEnv`.
- **Диагностика flow.** `sanitizeLogValue` заменяет управляющие символы и разделители строк в
  полях, которые печатаются в сообщениях, включая идентификаторы и концы рёбер.
- **Секреты в `.env`.** На POSIX `writeEnvSecure` выставляет права `0600` до записи через тот же
  файловый дескриптор. В README hostname форматируется как однострочный текст внутри кода.
- **`keepNames` в бандл-скрипте Cloud Functions.** Сгенерированный `bundle-cloud.js` включал
  `keepNames: true` — esbuild превращает его в per-instance `__name()` (defineProperty на каждый
  создаваемый объект), и обработка запроса замедлялась на 40–60% (профиль: 38% CPU хот-цикла
  в `__name`/`defineProperty`). Флаг убран из всех бандл-скриптов генератора; ошибка подробнее
  описана в правиле 20. Эксперимент с цифрами — песочница `%TEMP%/bundle-audit-20261119`.

- **Выбор адаптеров по `platforms`.** Групповой пресет (`botPlatforms`/`voicePlatforms`) выбирается
  только когда выбран весь набор группы. Раньше `platforms: ["telegram"]` подключал ещё VK/MAX/Viber:
  их вебхуки без настроенного секрета принимали поддельные запросы. Тест —
  `flowGenerator.test.ts`, «Выбор платформ по flow.json».
- **`tokens` из недоверенного JSON.** Имя env-переменной берётся только из белого списка платформ
  (`PLATFORM_TOKEN_ENV_NAMES`); неизвестные ключи пропускаются с предупреждением и не
  попадают в `.env`/`serverless.yml`/`deploy.js`. Раньше `tokens.node_options`,
  `tokens.telegram_webhook_secret` внедряли `NODE_OPTIONS`, `NODE_TLS_REJECT_UNAUTHORIZED` и чужой
  секрет подписи. Тесты — `flowGenerator.test.ts`, «Токены из flow.json»; `consoleController.test.ts`.
- **Валидатор до генерации.** `validateFlowDocument(doc)` проверяет типы вложенных полей (кнопки,
  `text`/`tts`, карточки, ветви условий) и вызывается из `generateFromFlow` до создания каталога;
  `.env`-ссылка проверяется до первой записи. Раньше `validate` говорил «валиден», а генерация
  падала с `btn.title.trim is not a function`, оставляя частичный проект. Тесты —
  `flowGenerator.test.ts`, «validate до генерации».
- **Числовые значения `contains`.** Литерал вставляется только в канонической записи
  (`String(Number(value))`); `"01"` остаётся строкой. Раньше генерировался `String(01)` — TS1121.
- **Коды возврата usage-ошибок.** `create` без имени, `from-flow`/`validate`/`stats` без пути дают
  exit 1, а не 0: CI больше не считает неудачную генерацию успешной.
- **Имя проекта — ссылка.** `create <name>` с junction/symlink на месте имени требует `--force`;
  явный `params.path` сохраняет прежнее поведение.
- **Заполнение пустого `.env`.** `utils.mergeEnvFile` разбирает снимок `prepareEnvUpdate` через
  `node:util.parseEnv`, учитывая `export`, кавычки и комментарии. Тот же снимок проверяется перед заменой.
- **Проверки `from-flow` перед записью.** Общая схема проверяет тип `saveTo`. `checkEnvTarget` через
  `lstat` видит в том числе висячую ссылку `.env`.

## Тесты

Каркас платформы переносит токен конструктора в конфигурацию через `init()`.
При проактивной отправке чат входящего запроса не используется: приоритет у
`platformOptions.chatId`, затем у аргумента `send()`. Результат сетевого вызова
передаётся в `checkSendResult()`, чтобы ошибка не превращалась в успешную рассылку.

```bash
npx jest tests/cli
```

### Покрытые паттерны

| #       | Паттерн                 | Что проверяется                                 |
| ------- | ----------------------- | ----------------------------------------------- |
| 1       | Простая команда         | `addCommand`, `setText`                         |
| 2       | Кнопки                  | `addBtn`, `addLink`                             |
| 3       | Шаг с saveTo            | `saveTo`, `userCommand`                         |
| 4       | Инлайн action (rand)    | `rand()`, импорт                                |
| 5       | Условие (блок)          | Функция `__check(ctrl)`                         |
| 6       | Навигация               | `thisIntentName`                                |
| 7       | Полный цикл             | command → action → step → condition             |
| 8       | Карточка                | `card.addImage`                                 |
| 9       | TTS                     | `setTTS`                                        |
| 10      | HTTP                    | `async fetchWithTimeout`                        |
| 11      | Response блок           | `__help(ctrl)` вызов                            |
| 12      | Карточка в response     | Много изображений                               |
| 13      | isEnd                   | `ctrl.isEnd = true`                             |
| 14      | set_variable expression | ограниченная арифметика и `Number(userData)`    |
| 15      | isEmpty                 | `!ctrl.userData.x`                              |
| 16      | saveAs lowercase        | `toLowerCase()`                                 |
| 17      | Мульти-шаг цепочка      | 3 шага подряд                                   |
| 18      | Операторы               | gt, lt, contains, neq                           |
| 19      | Inline condition        | if/else в command                               |
| 20      | Кнопки в шаге           | `addBtn` в addStep                              |
| 21      | Ошибки                  | Missing file, invalid JSON, missing name/nodes  |
| 22      | Welcome/fallback        | Тексты приветствия                              |
| 23      | set_variable текст      | 'Hello world' → 'Hello world' (в кавычках)      |
| 24      | isNotEmpty              | `!!condVar && condVar !== ''`                   |
| 25      | helpText vs fallback    | helpText.text имеет приоритет                   |
| 26      | Branch → step           | thisIntentName вместо \_\_name(ctrl)            |
| 27      | Регистр слотов          | строки → нижний регистр, `isPattern` — как есть |
| db      | FileAdapter             | Импорт и использование                          |
| dbmongo | MongoAdapter            | Импорт и использование                          |
| dbnone  | Без адаптера            | Нет импорта                                     |
| edge    | Backticks               | Экранирование `` ` `` в тексте                  |
| edge    | ${}                     | Экранирование $ в тексте                        |
| edge    | Пустые {{}}             | Не ломает шаблонный литерал                     |
| edge    | Переменная с точкой     | Скобочный синтаксис `['user.name']`             |
| edge    | Backticks + {{var}}     | Смешанное экранирование                         |

## Проверки зависимостей и адресации

- Генератор Mongo использует peer-диапазон umbot, а не отдельный пин драйвера.
- Требование Node.js одинаково для `create` (шаблон `package.json.text`) и `from-flow`
  (`generatePackageJson`): `engines.node >= 24.0.0`, devDeps `@types/node 24`; обычный
  бандл (`template/scripts/bundle.js.text`) собирается с `target: 'node24'`. Dockerfile и
  `deploy.yml` уже на Node 24. Исключение — Yandex Cloud Functions: поддерживается только
  runtime `nodejs22`, поэтому `serverless.yml`/`scripts/deploy.js` остаются на 22, а облачный
  бандл собирается с `target: 'node22'` (см. `deployment.md`). При появлении `nodejs24`
  меняются только runtime и облачный target.
- Примеры адресации в platform scaffold включают реализацию `#callApi` через Request; тест компилирует их после раскомментирования.
