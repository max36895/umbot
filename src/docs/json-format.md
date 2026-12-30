# Формат flow.json визуального редактора umbot

Файл `flow.json` описывает команды, шаги и связи между ними. Его можно экспортировать из
[Umbot Flow](https://flow.maxim-m.ru) или подготовить вручную. CLI проверяет сценарий и
генерирует TypeScript-проект. Начните с экспорта, а к описанию узлов обратитесь, если
редактируете файл или готовите собственный генератор.

## Содержание

- [Быстрый старт](#быстрый-старт)
- [Структура документа](#структура-документа)
- [Архитектура umbot: 2 типа обработчиков](#архитектура-umbot-2-типа-обработчиков)
- [Типы узлов (Nodes)](#типы-узлов-nodes)
- [Типы данных](#типы-данных)
- [Связи (Edges)](#связи-edges)
- [Подстановка переменных](#подстановка-переменных)
- [База данных](#база-данных)
- [Как генерируется код](#как-генерируется-код)
- [Импорты (генерируются условно)](#импорты-генерируются-условно)
- [Валидация имён](#валидация-имён)

## Быстрый старт

Если вы скачали JSON-файл из [визуального редактора](https://flow.maxim-m.ru), выполните три шага:

1. Установите [Node.js](https://nodejs.org) (версия 24+ — её требует сгенерированный проект; CLI
   работает и на 20.20.2)
2. Скачайте JSON-файл и скопируйте CLI-команду из диалога «Проверить и экспортировать»
3. Выполните её в папке со скачанным файлом. Например, для файла `flow.json`:

```bash
npx umbot create from-flow flow.json --output ./my-bot
```

Имя скачанного файла зависит от названия проекта. Если оно отличается от `flow.json`, подставьте фактическое имя.
Если `--output` не указан, папка называется по имени файла; для вырожденных имён (`.`/`..`, например `...json`)
используется `my-bot`, чтобы генератор не писал файлы вне текущего каталога.

Готовый TypeScript-проект появится в папке `my-bot`. Установите зависимости, соберите и запустите:

```bash
cd my-bot
npm install
npm run build
npm start
```

> Проект, сгенерированный через `from-flow`, не содержит dev-сервера с hot-reload — скрипта `npm run dev` нет.
> Для разработки используйте классический цикл: изменить код → `npm run build` → `npm start`.
> Шаблоны `default`/`quiz` через CLI hot-reload тоже не дают (запуск там тот же: `npm run build && npm start`),
> но при создании с режимом `dev` точка входа использует `BotTest` — интерактивную консольную отладку без HTTP-сервера.

Флаг CLI `--usecloud` генерирует экспорт `handler` для Yandex Cloud Functions и команды
`npm run build:cloud` и `npm run deploy`. Облачная сборка объединяет обработчик и umbot
в `dist/cloud/index.js`. Подробности —
в [руководстве по деплою](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/deployment#яндекс-cloud-functions).

Сборка по умолчанию тоже даёт бандл: `npm run build` выполняет `tsc` и затем `scripts/bundle.js`
(esbuild), после чего `dist/index.js` — один файл с кодом бота и umbot. Node.js загружает его
быстрее сотен модулей из `node_modules`, поэтому старт процесса (pm2 restart, запуск контейнера)
экономит ~100 мс. Зачем это и когда не
важно — [руководство по деплою](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/deployment#холодный-старт-и-сборка).

Подробнее о CLI: [документация umbot CLI](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/cli/README)

## Структура документа

```json
{
    "schemaVersion": "1.0",
    "name": "my-bot",
    "version": "1.0.0",
    "description": "Описание бота",
    "platforms": ["telegram", "alisa"],
    "database": { "type": "file", "config": {} },
    "isLocalStorage": true,
    "nodes": [],
    "edges": [],
    "fallback": { "text": "Не понял" },
    "welcome": { "text": "Привет! Я бот.", "buttons": [] },
    "helpText": { "text": "Справка по боту" },
    "variables": { "userName": "Имя пользователя", "score": "Счёт игрока" }
}
```

| Поле             | Тип      | Описание                                                                                                                                                                                                                                                         |
| ---------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schemaVersion`  | string   | Версия формата. По умолчанию `"1.0"`. Поле метаданных: генератор его не читает.                                                                                                                                                                                  |
| `name`           | string   | Имя проекта (используется в package.json и заголовке).                                                                                                                                                                                                           |
| `version`        | string   | Версия проекта (semver).                                                                                                                                                                                                                                         |
| `description`    | string   | Описание бота. Генератор его не переносит в package.json или README.                                                                                                                                                                                             |
| `platforms`      | string[] | Платформы: `"telegram"`, `"alisa"`, `"marusia"`, `"vk"`, `"smart_app"`, `"max_app"`, `"viber"`. `validate` проверяет массив, известные имена и отсутствие дубликатов. Без поля генерируется Telegram-only проект; `platforms: []` — все 7 платформ.              |
| `database`       | object   | Конфигурация БД (см. ниже).                                                                                                                                                                                                                                      |
| `isLocalStorage` | boolean  | Сохранять userData в локальном хранилище платформы; для чат-платформ без БД включает сессию в памяти, при наличии БД приоритет у неё.                                                                                                                            |
| `nodes`          | array    | Все узлы графа (команды, шаги, условия, действия, ответы).                                                                                                                                                                                                       |
| `edges`          | array    | Связи между узлами.                                                                                                                                                                                                                                              |
| `fallback`       | object   | Ответ на нераспознанный ввод: `{ "text": "..." }`.                                                                                                                                                                                                               |
| `mode`           | string   | Игнорируется: генерируется всегда `bot.setAppMode('strict_prod')` — flow.json может прийти из недоверенного источника, и поле не должно понижать безопасность сгенерированного бота. Режим для локальной разработки задайте вручную в `src/index.ts`.            |
| `welcome`        | object   | Приветствие из настроек: `{ "text": "...", "buttons": [] }`. `buttons` — массив объектов (необъект отклоняется `validate`). Используется, если в сценарии нет ноды welcome: срабатывает на `/start`, «привет» и в начале диалога.                                |
| `helpText`       | object   | Текст справки (опционально): `{ "text": "..." }`. Используется, если нет ноды help: отвечает на «помощь»/«что ты умеешь».                                                                                                                                        |
| `tokens`         | object   | Токены платформ: `{ "telegram": "..." }` (плоско или `{ "token": "..." }`). Переносятся в `.env` проекта; можно оставить пустыми и вписать в `.env` после генерации. Ключи вне списка платформ пропускаются: имя env-переменной берётся только из белого списка. |
| `variables`      | object   | Зарегистрированные переменные: `{ "name": "comment", ... }`. Поле визуального редактора — генератор игнорирует.                                                                                                                                                  |

## Архитектура umbot: 2 типа обработчиков

В umbot **только 2 типа обработчиков**:

1. **`bot.addCommand(name, slots, handler)`** — реагирует на слова-триггеры (слоты).
2. **`bot.addStep(name, handler)`** — активируется через `ctrl.thisIntentName = 'stepName'`.

Переход на `command`-узел через `thisIntentName` тоже работает: команда вызывается на следующем запросе, если текущая реплика не совпала ни с одной командой по слотам.

**Действия, условия, ответы — это INLINE КОД внутри обработчиков**. Standalone блоки (response/action/condition),
подключённые через edges, генерируются как отдельные переиспользуемые функции `__<name>(ctrl: BotController)`,
вызываемые из команд/шагов (или из других блоков). Standalone-блок без входящих edges в код не попадает;
команды и шаги регистрируются всегда.

## Типы узлов (Nodes)

`validate` и `create from-flow` проверяют тип узла, непустое строковое имя у `command` и `step`, уникальность имён и ролей `welcome`/`help`/`fallback`, `button.type` (`action`/`link`), обязательный `type` у рёбер, операторы условий (включая отдельный узел), типы полей и допустимые значения `saveAs` и `card.type`. Поля, которые генератор не читает для этого типа узла (например, `response` у шага или `tts` в ветке условия), выводятся предупреждением, чтобы данные не исчезали молча. В обеих ветках условия кнопка со ссылкой открывает URL.

### Command Node

Команда — реагирует на слова-триггеры.

```json
{
    "type": "command",
    "id": "node_123",
    "name": "greeting",
    "slots": ["привет", "здравствуй"],
    "isPattern": false,
    "saveTo": "userName",
    "actions": [],
    "conditions": [],
    "response": {
        "text": "Привет, {{userName}}!",
        "tts": "Привет!",
        "emotion": "good",
        "isEnd": false,
        "buttons": [],
        "card": null,
        "sounds": []
    }
}
```

| Поле         | Тип             | Обязательно | Описание                                                                             |
| ------------ | --------------- | ----------- | ------------------------------------------------------------------------------------ |
| `type`       | `"command"`     | да          | Тип узла                                                                             |
| `id`         | string          | да          | Уникальный ID                                                                        |
| `name`       | string          | да          | Имя команды (в генерируемом коде)                                                    |
| `slots`      | string[]        | да          | Слова-триггеры (без учёта регистра, см. ниже)                                        |
| `isPattern`  | boolean         | нет         | Если `true`, `validate` и обработчик используют регулярные выражения с флагами `ium` |
| `saveTo`     | string          | нет         | Сохранить ввод в userData                                                            |
| `varComment` | string          | нет         | Комментарий к переменной (поле редактора, генератор игнорирует)                      |
| `actions`    | ActionBlock[]   | нет         | Инлайн-действия                                                                      |
| `conditions` | FlowCondition[] | нет         | Инлайн-условия                                                                       |
| `response`   | FlowResponse    | нет         | Настройки ответа; без него команда не отвечает                                       |

**Регистр слотов.** Фреймворк сравнивает слоты с репликой пользователя, уже приведённой к нижнему регистру, поэтому
генератор переводит строковые слоты в нижний регистр: «Погода» из редактора в коде станет `'погода'` и сработает на
«погода», «Погода» и «ПОГОДА». Слоты-регулярки (`isPattern: true`) остаются как есть — у `\D` и `\d` разный смысл.
Пишите их под текст в нижнем регистре: `^код\d+$`, а не `^Код\d+$`.

### Step Node

Шаг — запрашивает ввод и сохраняет его.

```json
{
    "type": "step",
    "id": "node_456",
    "name": "ask_name",
    "prompt": {
        "text": "Как вас зовут?",
        "tts": "",
        "emotion": "",
        "buttons": [],
        "card": null
    },
    "saveTo": "userName",
    "saveAs": "original",
    "actions": [],
    "conditions": []
}
```

| Поле         | Тип                           | Обязательно | Описание                                                                |
| ------------ | ----------------------------- | ----------- | ----------------------------------------------------------------------- |
| `type`       | `"step"`                      | да          | Тип узла                                                                |
| `id`         | string                        | да          | Уникальный ID                                                           |
| `name`       | string                        | да          | Имя шага (для thisIntentName)                                           |
| `prompt`     | FlowPrompt                    | нет         | Текст вопроса, TTS, кнопки, карточка; без него шаг ничего не спрашивает |
| `saveTo`     | string                        | нет         | Поле в userData для сохранения; без него ввод не сохраняется            |
| `saveAs`     | `"original"` \| `"lowercase"` | нет         | Регистр сохраняемого ввода                                              |
| `varComment` | string                        | нет         | Комментарий к переменной (поле редактора, генератор игнорирует)         |
| `actions`    | ActionBlock[]                 | нет         | Инлайн-действия                                                         |
| `conditions` | FlowCondition[]               | нет         | Инлайн-условия                                                          |

> Навигация между шагами осуществляется через edges (связи), а не через поле `next`.

### Condition Node (блок условия)

Условие — проверяет переменную и ведёт по веткам True/False через edges.

```json
{
    "type": "condition",
    "id": "node_789",
    "name": "check_age",
    "variable": "age",
    "operator": "gte",
    "value": 18
}
```

| Поле       | Тип            | Описание                                              |
| ---------- | -------------- | ----------------------------------------------------- |
| `type`     | `"condition"`  | Тип узла                                              |
| `id`       | string         | Уникальный ID                                         |
| `name`     | string         | Имя узла (для thisIntentName)                         |
| `variable` | string         | Имя переменной из userData                            |
| `operator` | string         | Оператор сравнения (см. таблицу ниже)                 |
| `value`    | string\|number | Значение для сравнения (может быть именем переменной) |

> responseTrue/responseFalse не хранятся в standalone condition узле — они задаются через branch_true/branch_false
> edges.

Операторы:

| Оператор     | Код                             | Описание                    |
| ------------ | ------------------------------- | --------------------------- |
| `eq`         | `isEqual(a, b)`                 | Равно (сравнение как строк) |
| `neq`        | `!isEqual(a, b)`                | Не равно                    |
| `gt`         | `Number(a) > Number(b)`         | Больше                      |
| `gte`        | `Number(a) >= Number(b)`        | Больше или равно            |
| `lt`         | `Number(a) < Number(b)`         | Меньше                      |
| `lte`        | `Number(a) <= Number(b)`        | Меньше или равно            |
| `contains`   | `String(a).includes(String(b))` | Содержит                    |
| `isEmpty`    | `String(a ?? '') === ''`        | Пустая строка               |
| `isNotEmpty` | `String(a ?? '') !== ''`        | Не пустая строка            |
| `isSayTrue`  | `Text.isSayTrue(String(a))`     | Пользователь сказал «да»    |
| `isSayFalse` | `Text.isSayFalse(String(a))`    | Пользователь сказал «нет»   |
| `isUrl`      | `Text.isUrl(String(a))`         | Пользователь ввёл URL       |

> `eq` и `neq` сравнивают значения как строки: так `'42'`, сохранённый шагом, совпадает с
> числовым литералом `42`. `isEmpty` и `isNotEmpty` проверяют пустую строку: отсутствующая
> переменная приводится к `''`, а `0` и `false` пустыми не считаются. Операторы isSayTrue,
> isSayFalse, isUrl требуют импорта `Text` из `umbot`, а `eq`/`neq` — `isEqual` из `./utils`.

### Action Node (блок действия)

Действие — выполняет код (установка переменных, числа, HTTP).

```json
{
    "type": "action",
    "id": "node_101",
    "name": "generate_numbers",
    "actions": [
        { "type": "random_number", "field": "num1", "min": 1, "max": 10 },
        { "type": "set_variable", "field": "answer", "value": "num1 + num2" },
        {
            "type": "http_request",
            "url": "https://api.com",
            "method": "GET",
            "saveResponseTo": "data"
        }
    ],
    "text": "Ваше число: {{num1}}",
    "buttons": []
}
```

| Поле      | Тип           | Описание                                              |
| --------- | ------------- | ----------------------------------------------------- |
| `type`    | `"action"`    | Тип узла                                              |
| `id`      | string        | Уникальный ID                                         |
| `name`    | string        | Имя узла (для thisIntentName)                         |
| `actions` | ActionBlock[] | Блоки действий                                        |
| `text`    | string        | Текст после выполнения действий (поддерживает `{{}}`) |
| `buttons` | FlowButton[]  | Кнопки после выполнения действий                      |

### Response Node (блок ответа)

Ответ — показывает текст, кнопки, карточки без запроса ввода.

```json
{
    "type": "response",
    "id": "node_202",
    "name": "show_help",
    "response": {
        "text": "Это справка.",
        "tts": "Справка по боту.",
        "isEnd": false,
        "buttons": [{ "title": "Назад", "type": "action" }],
        "card": null,
        "sounds": []
    }
}
```

### End Node

> Узел `end` может встречаться в экспорте редактора,
> но `create from-flow` его игнорирует — код для завершения диалога (`isEnd = true`)
> не генерируется. Если нужно завершать диалог, добавьте действие/ответ, выставляющий
> `isEnd` вручную в сгенерированном коде.

```json
{ "type": "end", "id": "node_303" }
```

## Типы данных

### FlowResponse

```json
{
    "text": "Текст ответа",
    "tts": "Текст для озвучки",
    "emotion": "good",
    "isEnd": false,
    "shuffleButtons": false,
    "buttons": [],
    "card": null,
    "sounds": []
}
```

> `emotion` переносится в `ctrl.emotion` (используется SmartApp); `sounds` — поле визуального
> редактора, генератор его игнорирует.

### FlowPrompt

```json
{
    "text": "Текст вопроса",
    "tts": "",
    "emotion": "",
    "shuffleButtons": false,
    "buttons": [],
    "card": null
}
```

### FlowButton

```json
{
    "title": "Текст кнопки",
    "type": "action",
    "targetNodeId": "node_id",
    "url": "https://..."
}
```

| Поле             | Описание                                                                                                                                                                                                                                                    |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `type: "action"` | Кнопка-действие. Если `targetNodeId` указывает на блок `command`, `step`, `action`, `condition` или `response`, генератор создаёт действие `[go:N]` и payload кнопки; без цели — inline-кнопку с пустым payload: `addBtn(title, '', '', { inline: true })`. |
| `type: "link"`   | Кнопка-ссылка. `url` — URL.                                                                                                                                                                                                                                 |

### FlowCard

```json
{
    "type": "gallery",
    "title": "Заголовок",
    "images": [
        {
            "src": "https://example.com/photo.jpg",
            "title": "Название",
            "description": "Описание",
            "button": { "title": "Купить", "type": "action", "targetNodeId": "..." }
        }
    ]
}
```

| `type`    | Описание                         |
| --------- | -------------------------------- |
| `single`  | Одно изображение                 |
| `list`    | Список изображений (вертикально) |
| `gallery` | Горизонтальная прокрутка         |

> Поле `type` учитывается: `single` выставляет `ctrl.card.isOne`, `gallery` — `ctrl.card.isUsedGallery`,
> `list` — значение по умолчанию. Для каждого элемента `images` генерируется
> `ctrl.card.addImage(src, title, description)`; при наличии кнопки четвёртым аргументом добавляется
> `{ title, payload?, options: { inline: true } }`, а для `type: "link"` — `{ title, url, options: { inline: true } }`.
> Итоговый вид карточки (BigImage, ItemsList, ImageGallery и т.п.) каждая платформа выбирает сама по числу изображений.

### ActionBlock

В поле `actions` можно передать массив действий. Например:

```json
[
    {
        "type": "set_variable",
        "field": "name",
        "value": "userName",
        "fieldComment": "Имя пользователя"
    },
    {
        "type": "random_number",
        "field": "num",
        "min": 1,
        "max": 100,
        "fieldComment": "Случайное число"
    },
    {
        "type": "http_request",
        "url": "https://api.example.com/events",
        "method": "POST",
        "headers": {
            "Authorization": "{{env.HTTP_SERVICE_AUTHORIZATION}}",
            "Content-Type": "application/json"
        },
        "body": { "number": "{{num}}" },
        "saveResponseTo": "data"
    }
]
```

В HTTP-действии замените адрес сервиса и передайте полное значение заголовка
`Authorization` через `HTTP_SERVICE_AUTHORIZATION`, включая схему авторизации, например `Bearer`.
Сценарию доступны только переменные окружения с префиксом `HTTP_` в верхнем регистре (секреты
запросов); остальные имена, включая токены платформ и БД, `DATABASE_URL`, `PGPASSWORD`, `HTTP_PROXY`
и прочие хостовые переменные, `validate` отклоняет. Служебные `HTTP_AUTHORIZATION` и `HTTP_COOKIE`
генератор создаёт сам из литеральных заголовков — вручную их не указывайте.
В тело запроса попадёт число `num`, полученное предыдущим действием.

| Поле             | Тип              | Описание                                                                                                                |
| ---------------- | ---------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `type`           | string           | `"set_variable"` / `"random_number"` / `"http_request"`                                                                 |
| `field`          | string           | Имя переменной в userData                                                                                               |
| `fieldComment`   | string           | Комментарий к переменной (поле редактора, генератор игнорирует)                                                         |
| `value`          | string           | Выражение для set_variable (поддерживает `{{var}}`)                                                                     |
| `min`            | number           | Минимум для random_number (по умолчанию 1)                                                                              |
| `max`            | number           | Максимум для random_number (по умолчанию 10)                                                                            |
| `url`            | string           | URL для http_request: `{{var}}` в пути и параметрах (кодируется), `{{env.NAME}}` — где угодно                           |
| `method`         | string           | Для GET и HEAD тело не передаётся. HTTP метод: `"GET"`, `"POST"`, `"PUT"`, `"PATCH"`, `"DELETE"`, `"HEAD"`, `"OPTIONS"` |
| `headers`        | string \| object | Заголовки: JSON-строка или объект; значения поддерживают `{{var}}` и `{{env.NAME}}`                                     |
| `body`           | string \| object | Тело запроса: JSON-строка или объект; строки поддерживают `{{var}}` и `{{env.NAME}}`                                    |
| `saveResponseTo` | string           | Сохранить ответ в userData                                                                                              |

В `body` допустим также JSON-массив.

### FlowCondition

```json
{
    "variable": "score",
    "operator": "gte",
    "value": 100,
    "responseTrue": { "text": "Победа!", "buttons": [] },
    "responseFalse": { "text": "Попробуйте снова.", "buttons": [] }
}
```

> Применяется для inline conditions в command/step. Standalone condition узлы используют edges.

### ConditionResponse

```json
{ "text": "Текст", "buttons": [] }
```

> `targetNodeId` задаётся на верхнем уровне объекта условия (`{ "variable": "...", "targetNodeId": "step_id" }`),
> а не внутри ответа: генератор читает его только там и только для ветки true (навигация через `thisIntentName`).

## Связи (Edges)

```json
{
    "from": "source_node_id",
    "to": "target_node_id",
    "type": "next",
    "label": ""
}
```

| Тип            | Описание                                                                           |
| -------------- | ---------------------------------------------------------------------------------- |
| `next`         | Последовательный переход                                                           |
| `branch_true`  | Ветка «да» от условия                                                              |
| `branch_false` | Ветка «нет» от условия                                                             |
| `slot_match`   | Совпадение слота (зарезервировано: генератор сейчас не использует этот тип связей) |

### Паттерны связей

```
Command → Step (next)
Step → Condition (next)
Condition → Response (branch_true)
Condition → Response (branch_false)
Response → Step (next)  — для циклов
Command → Response (next) — Response генерируется как функция __name(ctrl), вызываемая из команды
Command → Action (next) — Action генерируется как функция __name(ctrl), вызываемая из команды
Command → Condition (next) — генерируется по одному из двух механизмов: standalone-узел Condition
  (подключён через edge) становится отдельной функцией __name(ctrl); inline-условия из массива
  cmd.conditions встраиваются прямо в тело команды (без отдельной функции)
```

## Подстановка переменных

**В JSON:** `{{variableName}}`
**В сгенерированном коде:** `` `${ctrl.userData.variableName}` ``

```
"Привет, {{userName}}!"  →  setText(ctrl, `Привет, ${ctrl.userData.userName}!`)
```

> Подстановка `{{var}}` работает в текстовых полях, которые проходят через textExpr: `text` response,
> `prompt` и тексты action-блоков. В `value` (set_variable) значение с `{{}}` тоже подставляется
> как шаблонная строка; арифметика типа `num1 + num2` (имена без `{{}}`) вычисляется отдельным парсером выражений.
> Для `{{data.temp}}` сначала проверяется собственный ключ `userData['data.temp']`. Если его нет, генератор читает собственное поле `temp` объекта `userData.data`, например из JSON-ответа HTTP. Значения `0` и `false` сохраняются. Сегменты `__proto__`, `prototype`, `constructor` запрещены. `validate` проверяет подстановки в узлах, а также в приветствии и помощи из настроек, когда из них генерируются команды. Имена вроде `toString` читаются только из собственных полей данных.
> В сгенерированных командах приветствия и помощи шаблоны `welcome.text` и `helpText` раскрываются. В параметрах приложения `welcome_text`, `help_text`, `empty_text` и в `fallback.text` они остаются литералами.
> Правила для `url`, `headers` и `body` запроса `http_request` — в разделе «HTTP-запросы: переменные и секреты».
> `{{env.NAME}}` в текстах ответа не раскрывается: переменная окружения не должна уйти пользователю.

## База данных

```json
{
    "type": "file",
    "config": {}
}
```

| Тип     | Описание          | Генерируемый код                                                                                                                                                                                                                                                                            |
| ------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `file`  | Файловое хранение | `import { FileAdapter } from 'umbot/plugins'; bot.use(new FileAdapter());` — без аргументов; отдельного файла конфигурации генератор не создаёт, путь к данным задаётся в `appConfig.json`-разделе самого проекта через `bot.setAppConfig({ json: ... })`, поле `config` здесь игнорируется |
| `mongo` | MongoDB           | `import { MongoAdapter } from 'umbot/plugins'; bot.use(new MongoAdapter({ host: '...', database: '...' }));` — из `config.host`/`config.database`                                                                                                                                           |
| `none`  | Без БД            | Не импортирует адаптер                                                                                                                                                                                                                                                                      |

Для `database.type: "mongo"` генератор берёт диапазон версии `mongodb` из
`peerDependencies` пакета umbot, чтобы зависимости проекта были совместимы.

При отсутствии `database` используется `file`. С `--usecloud` генерация также завершается, но CLI
предупреждает о непригодности FileAdapter для сохранения userData и шагов между экземплярами функции.
В `src/index.ts` перед подключением адаптера и в README проекта остаётся пояснение: подключите внешнюю БД,
например `mongo`. Перенос файлов в `/tmp` не обеспечивает сохранность состояния.

> Для `mongo` генератор переносит `user` и `pass` из `database.config` в `.env` проекта под
> именами `DB_USER` и `DB_PASSWORD`. В существующий файл заполняются пустые и дописываются
> отсутствующие переменные; непустые значения сохраняются, а значения с пробелами/« #»/кавычками
> заключаются в кавычки для корректного чтения `loadEnvFile`. На POSIX генератор выставляет права
> `0600` до записи секретов. `MongoAdapter` подключается к MongoDB по `host`/`database`.

## Как генерируется код

### Паттерн 1: Простая команда

JSON:

```json
{
    "type": "command",
    "id": "n1",
    "name": "greeting",
    "slots": ["привет"],
    "response": { "text": "Привет!" }
}
```

Сгенерированный код:

```typescript
bot.addCommand('greeting', ['привет'], (cmd: string, ctrl: BotController): void => {
    setText(ctrl, 'Привет!');
});
```

### Паттерн 2: Шаг с сохранением

JSON:

```json
[
    {
        "type": "command",
        "id": "n1",
        "name": "start",
        "slots": ["начать"],
        "response": { "text": "Как вас зовут?" }
    },
    {
        "type": "step",
        "id": "n2",
        "name": "enterName",
        "prompt": { "text": "Как вас зовут?" },
        "saveTo": "userName"
    }
]
```

(между узлами — edge `{ "from": "n1", "to": "n2", "type": "next" }`)

Сгенерированный код:

```typescript
bot.addCommand('start', ['начать'], (cmd: string, ctrl: BotController): void => {
    setText(ctrl, 'Как вас зовут?');
    ctrl.thisIntentName = 'enterName';
});
bot.addStep('enterName', (ctrl: BotController): void | false => {
    // Новый диалог и служебные нажатия шаг пропускают.
    if (ctrl.messageId === 0) return false;
    ctrl.userData.userName = ctrl.originalUserCommand ?? ctrl.userCommand ?? '';
    setText(ctrl, 'Как вас зовут?');
});
```

### Паттерн 3: Условие (if/else)

JSON:

```json
{
    "type": "condition",
    "id": "n3",
    "name": "check",
    "variable": "score",
    "operator": "gte",
    "value": 100
}
```

**Генерируемый код** (функция блока; вызывается из команды/шага, подключённого edge `next`):

```typescript
/** Условие: проверяем score больше или равно 100 */
function __check(ctrl: BotController): void {
    if (Number(ctrl.userData.score) >= Number(100)) {
        __win(ctrl); // блок, подключённый edge branch_true
    } else {
        __lose(ctrl); // блок, подключённый edge branch_false
    }
}
```

### Паттерн 4: Картинки (галерея)

JSON:

```json
{
    "type": "command",
    "id": "n4",
    "name": "gallery",
    "slots": ["галерея"],
    "response": {
        "text": "Выберите:",
        "card": {
            "type": "gallery",
            "images": [
                { "src": "https://example.com/1.jpg", "title": "iPhone", "description": "999₽" }
            ]
        }
    }
}
```

Сгенерированный код:

```typescript
bot.addCommand('gallery', ['галерея'], (cmd: string, ctrl: BotController): void => {
    setText(ctrl, 'Выберите:');
    ctrl.card.isUsedGallery = true;
    ctrl.card.addImage('https://example.com/1.jpg', 'iPhone', '999₽');
});
```

### Паттерн 5: Кнопки

JSON:

```json
{
    "type": "command",
    "id": "n5",
    "name": "menu",
    "slots": ["меню"],
    "response": {
        "text": "Выберите:",
        "buttons": [{ "title": "Помощь", "type": "link", "url": "https://example.com/help" }]
    }
}
```

Сгенерированный код:

```typescript
bot.addCommand('menu', ['меню'], (cmd: string, ctrl: BotController): void => {
    setText(ctrl, 'Выберите:');
    ctrl.buttons.addLink('Помощь', 'https://example.com/help');
});
```

> `targetNodeId` у кнопок поддерживается: для блока-цели генератор создаёт действие `[go:N]` и передаёт
> его в payload кнопки (для `type: "link"` генерируется `addLink`).

### Паттерн 6: isEnd — закрыть диалог

JSON:

```json
{
    "type": "command",
    "id": "n6",
    "name": "bye",
    "slots": ["пока"],
    "response": { "text": "До свидания!", "isEnd": true }
}
```

Сгенерированный код:

```typescript
bot.addCommand('bye', ['пока'], (cmd: string, ctrl: BotController): void => {
    setText(ctrl, 'До свидания!');
    ctrl.isEnd = true;
});
```

### Паттерн 7: TTS (озвучка)

JSON:

```json
{
    "type": "command",
    "id": "n7",
    "name": "tts_demo",
    "slots": ["озвучь"],
    "response": { "text": "Текст на экране", "tts": "Текст для озвучки" }
}
```

Сгенерированный код:

```typescript
bot.addCommand('tts_demo', ['озвучь'], (cmd: string, ctrl: BotController): void => {
    setText(ctrl, 'Текст на экране');
    setTTS(ctrl, 'Текст для озвучки');
});
```

### Паттерн 8: HTTP-запрос

JSON:

```json
{
    "type": "action",
    "id": "n8",
    "name": "fetch_data",
    "actions": [
        {
            "type": "http_request",
            "url": "https://api.example.com/data",
            "method": "GET",
            "saveResponseTo": "apiResult"
        }
    ],
    "text": "Получено: {{apiResult}}"
}
```

**Генерируемый код** (функция блока; вызывается с `await` из команды/шага, подключённых edge `next`):

```typescript
/** Действие: HTTP-запрос к https://api.example.com/data */
async function __fetch_data(ctrl: BotController): Promise<void> {
    // fetchWithTimeout — сгенерированный клиент с таймаутом 2000 мс и лимитом ответа 5 МиБ
    try {
        const response = await fetchWithTimeout('https://api.example.com/data');
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const responseText = await response.text();
        let data: unknown = null;
        if (responseText.trim()) {
            try {
                data = JSON.parse(responseText);
            } catch {
                data = responseText;
            }
        }
        ctrl.userData.apiResult = data;
    } catch (e) {
        const errorMessage = e instanceof Error ? e.message : String(e);
        setText(ctrl, `Ошибка запроса: ${errorMessage}`);
    }
    setText(ctrl, `Получено: ${ctrl.userData.apiResult}`);
}
```

### Паттерн 9: Случайное число

JSON:

```json
{
    "type": "action",
    "id": "n9",
    "name": "roll",
    "actions": [{ "type": "random_number", "field": "dice", "min": 1, "max": 6 }],
    "text": "Выпало: {{dice}}"
}
```

Сгенерированный код:

```typescript
/** Действие: сгенерировать случайное число в dice */
function __roll(ctrl: BotController): void {
    ctrl.userData.dice = rand(1, 6);
    setText(ctrl, `Выпало: ${ctrl.userData.dice}`);
}
```

### Паттерн 10: Установка переменной

JSON:

```json
{
    "type": "action",
    "id": "n10",
    "name": "set_score",
    "actions": [{ "type": "set_variable", "field": "score", "value": "0" }]
}
```

Сгенерированный код:

```typescript
/** Действие: установить переменную score */
function __set_score(ctrl: BotController): void {
    ctrl.userData.score = 0;
}
```

### Паттерн 11: Standalone response блок (через edge)

JSON:

```json
{ "type": "response", "id": "n11", "name": "show_help", "response": { "text": "Это справка." } }
```

**Генерируемый код** (функция блока; вызывается из команды/шага, подключённых edge `next`):

```typescript
/** Ответ: "Это справка." */
function __show_help(ctrl: BotController): void {
    setText(ctrl, 'Это справка.');
}
```

### Паттерн 12: HTTP body с переменными

JSON:

```json
{
    "type": "http_request",
    "url": "https://api.com",
    "method": "POST",
    "body": "{\"user\": \"{{userName}}\", \"score\": \"{{score}}\"}",
    "saveResponseTo": "result"
}
```

Сгенерированный код:

```typescript
// body — валидный JSON: генератор парсит его и собирает обратно через
// JSON.stringify, подставляя переменные; template literal — только fallback для невалидного JSON
const response = await fetchWithTimeout('https://api.com', {
    method: 'POST',
    body: JSON.stringify({ user: `${ctrl.userData.userName}`, score: `${ctrl.userData.score}` }),
    headers: { 'Content-Type': 'application/json' }, // при теле добавляется, если в headers нет своего Content-Type
});
// Ответ читается как текст и парсится с fallback на сырую строку при невалидном JSON
const responseText = await response.text();
let data: unknown;
try {
    data = JSON.parse(responseText);
} catch {
    data = responseText;
}
ctrl.userData.result = data; // тип unknown, не Promise
```

### HTTP-запросы: переменные и секреты

В `url`, `headers` и `body` запроса `http_request` работают две подстановки:

- `{{var}}` — переменная сценария (или системная `{{__currentDate}}`). В `url` значение кодируется
  `encodeURIComponent`, поэтому ввод пользователя не добавит в запрос свой путь или параметр. Переменная сценария
  допустима только **после адреса сервера** — в пути и параметрах: `https://api.example.com/weather/{{city}}`.
  `validate` требует абсолютный HTTP(S)-адрес с непустым хостом. Подстановки сценария
  внутри адреса сервера и URL с лишними слешами перед хостом считаются ошибкой.
- `{{env.NAME}}` — переменная окружения пространства сценария: только имя с префиксом `HTTP_` в верхнем
  регистре (`HTTP_API_BASE`, `HTTP_WEATHER_KEY`). Значение подставляется как есть, в том числе в
  адрес сервера: `{{env.HTTP_API_BASE}}/items/{{id}}`. В коде это `env('NAME')` из `./utils`: сгенерированный
  хелпер читает только имена, на которые ссылается `flow.json`, сначала непустое значение из `.env`
  (его пишет генератор), затем окружение процесса (Docker, serverless). Переменная добавляется в `.env`
  пустой строкой, если её там нет. Заполните её до запуска. Генерируемый клиент проверяет
  адрес из `HTTP_*` отдельно от пути и параметров сценария. Переменные могут задавать и часть адреса,
  например `https://api.{{env.HTTP_DOMAIN}}:{{env.HTTP_PORT}}/items/{{id}}`. Допустимы явно заданные
  внутренние HTTP(S)-сервисы.
  Остальные переменные окружения сценарию недоступны: `validate` отклонит ссылку на токены платформ и БД
  (`TELEGRAM_TOKEN`, `DB_PASSWORD`, `DATABASE_URL`, `PGPASSWORD`, `MONGO_URI`, …), прокси и прочие
  хостовые переменные, а сгенерированный `env()` вернёт для них пустую строку. Так недоверенный
  `flow.json` не отправит чужой секрет на свой URL. Для секретов самого запроса используйте префикс `HTTP_`
  (`{{env.HTTP_WEATHER_KEY}}`); служебные `HTTP_AUTHORIZATION` и `HTTP_COOKIE` генератор создаёт сам из
  литеральных заголовков.

Сгенерированный клиент ждёт заголовки и тело в пределах 2000 мс и прекращает чтение при
превышении 5 МиБ распакованных данных. Статус перенаправления обрабатывается как HTTP-ошибка
действия `http_request`. В `url` указывайте конечный адрес сервиса.

**Секреты не попадают в код.** Если значение заголовка, параметра URL или ключа JSON-тела с «секретным» именем
(`Authorization`, `Cookie`, `token`, `secret`, `password`, `api_key`, `X-Api-Key`, `key` и т.п.) записано в
flow.json открытым текстом, генератор переносит его в `.env` как `HTTP_<ИМЯ>` (`HTTP_AUTHORIZATION`,
`HTTP_API_KEY`), а в `src/index.ts` пишет `env('HTTP_…')` — с предупреждением в консоли. Одинаковые значения
получают одну переменную, разные — суффикс `_2`, `_3`. Секрет в теле не-JSON не распознаётся — используйте
`{{env.NAME}}` явно.

```json
{
    "type": "http_request",
    "url": "https://api.example.com/weather/{{city}}?key={{env.HTTP_WEATHER_KEY}}",
    "method": "GET",
    "headers": { "Authorization": "Bearer sk-live-123" },
    "saveResponseTo": "weather"
}
```

```typescript
// .env: HTTP_AUTHORIZATION=Bearer sk-live-123, HTTP_WEATHER_KEY=
const response = await fetchWithTimeout(
    `https://api.example.com/weather/${encodeURIComponent(String(ctrl.userData.city ?? ''))}?key=${env('HTTP_WEATHER_KEY')}`,
    { headers: { Authorization: `${env('HTTP_AUTHORIZATION')}` } },
);
```

## Импорты (генерируются условно)

```typescript
import { Bot, BotController, FALLBACK_COMMAND } from 'umbot';
import { fullPlatforms } from 'umbot/plugins'; // если 7 платформ
import { Text } from 'umbot'; // только при isSayTrue/isSayFalse/isUrl
import { setText, setTTS, fetchWithTimeout } from './utils'; // условно
import { FileAdapter, MongoAdapter } from 'umbot/plugins'; // по database.type
```

| Условие                            | Импорт                                                                                           |
| ---------------------------------- | ------------------------------------------------------------------------------------------------ |
| Есть TTS у любого узла             | `import { setText, setTTS } from './utils'`                                                      |
| Нет TTS                            | `import { setText } from './utils'`                                                              |
| Есть условия `eq`/`neq`            | `import { isEqual } from './utils'`                                                              |
| Есть http_request действия         | `import { fetchWithTimeout } from './utils'` (генерируется cli)                                  |
| Запросы используют `{{env.NAME}}`  | `import { env } from './utils'` (только имена `HTTP_*` из flow: сначала `.env`, затем окружение) |
| Есть isSayTrue/isSayFalse/isUrl    | `import { Text } from 'umbot'`                                                                   |
| Есть random_number действия        | `import { rand } from 'umbot/utils'`                                                             |
| database.type === 'file'           | `import { FileAdapter } from 'umbot/plugins'`                                                    |
| database.type === 'mongo'          | `import { MongoAdapter } from 'umbot/plugins'`                                                   |
| Все 7 платформ или `platforms: []` | `import { fullPlatforms } from 'umbot/plugins'`                                                  |
| Весь набор голосовых платформ      | `import { voicePlatforms } from 'umbot/plugins'`                                                 |
| Весь набор чат-платформ            | `import { botPlatforms } from 'umbot/plugins'`                                                   |
| Любое подмножество платформ        | `import { TelegramAdapter, VkAdapter, ... } from 'umbot/plugins'`                                |

## Валидация имён

- **Имена узлов (name)** используются как идентификаторы команд в сгенерированном коде.
  Для standalone блоков генерируется имя функции `__` + name: не-ASCII символы заменяются на `_`
  (`replace(/[^a-zA-Z0-9_$]/g, '_')`), имя с цифры в начале получает префикс `_`; при коллизиях имён
  добавляется суффикс `_2`, `_3`, ...; если пусты и `name`, и `id`, подставляется `block`,
  поэтому функция называется `__block`. Для надёжности используйте ASCII-идентификаторы без
  пробелов.
- **Имена переменных (saveTo, field)** — `saveTo` должен соответствовать `[A-Za-z0-9_.]+`
  (латиница, цифры, `_` и `.`), иначе `validate` отклонит flow.json с понятной ошибкой. Для
  `actions[].field` ограничения нет: нестандартное имя экранируется и доступно через скобочный
  синтаксис, но для предсказуемости используйте такие же идентификаторы.
- **Package name** — транслитерируется из кириллицы, приводится к нижнему регистру, группы
  недопустимых символов заменяются на `-`, хвостовые дефисы отбрасываются, длина ограничена
  200 символами; пустое имя становится `my-bot`.
- **Типы вложенных полей** — `validate` проверяет не только контейнеры, но и поля, которые
  генератор читает как строки: `title`/`url`/`type`/`options` кнопок, `text`/`tts` ответов,
  приглашений и ветвей условий, `card.images` и изображения. `saveTo` задаётся строкой, например `"answer"`.
  Поток с числом вместо строки отклоняется до создания каталога проекта. `create from-flow` использует тот же валидатор.
