---
name: umbot-platform-add
description: Добавить адаптер новой платформы в umbot (src/plugins/platforms/<Name>/) — каркас, контракт BasePlatform, кнопки/карточки, тесты, регистрация. Используй при "добавь платформу X", "нужна поддержка WhatsApp / Discord / Mattermost", "платформа X появилась, надо адаптер".
---

# Platform Add: скилл для добавления новой платформы

## Назначение

Добавить адаптер для новой платформы в `src/plugins/platforms/<Name>/`. Скилл проводит
пошагово: от анализа API платформы до готовых файлов и тестов.

## Стандарт качества (обязателен)

Адаптер обязан соответствовать `.agents/quality-standards.md` и проходить ревью `umbot-code-review` как чужой: за код не должно быть стыдно. Коротко:

- **Читаемость**: понятные имена, одна ответственность на функцию, без дублирования и «магии»; комментарий объясняет «почему», а не «что».
- **Без костылей**: никаких временных решений, `any`/`@ts-ignore`, `eslint-disable` без обоснования, пустых `catch`, мёртвого и закомментированного кода. Если без костыля не выходит — ищи корневую причину; исключение согласуй с владельцем и задокументируй.
- **Лучшее решение**: если платформа допускает несколько способов маппинга — сравни варианты (корректность, лимиты, простота) и выбери лучший; очевидно единственный правильный — сразу к реализации (`.agents/quality-standards.md`, раздел 2).
- **Масштабируемость и производительность**: осознанная сложность, отсутствие лишней работы на горячем пути, ограниченная память; изменение горячего пути подтверждается замером «до/после».
- **Надёжность и безопасность**: все ошибки и промисы обработаны, внешние входы валидируются, секреты не логируются, у сетевых вызовов есть таймаут, граничные и конкурентные сценарии закрыты тестами.
- **Линт**: 0 ошибок и 0 предупреждений — предупреждение считается незакрытым дефектом; `prettier` и сборка чистые.
- **Тесты**: по `umbot-write-tests` — тест ловит реальный дефект; для критичного пути покрыты идеальный, граничный, негативный и худший сценарии.

## Триггер

- "добавь платформу X"
- "нужна поддержка WhatsApp / Discord / MatterMost"
- "платформа X появилась, надо адаптер"

## Воркфлоу (строго по шагам)

### Шаг 0: Собери требования у автора

Спроси:

1. Как называется платформа коротким именем (для T\_<NAME>)? (латиница, snake_case)
2. Webhook или polling? (если оба — начнём с webhook)
3. Какой тип авторизации? (бот-токен в URL, header, HMAC signature)
4. Какой формат кнопок? (inline/reply/custom — для понимания Adapter)
5. Есть ли карточки/галереи/аудио?
6. Есть ли служебные события (user joined, message deleted)?
7. Есть ли групповые чаты и треды? (что в webhook обозначает чат — нужен `controller.chatId`/`threadId`)
8. Поддерживает ли API edit/delete/reply сообщений? (если да — реализуй optional-методы контракта, см. шаг 3)

Если автор не знает деталей — попроси JSON запроса/ответа из API-документации платформы.

### Шаг 1: Изучи API платформы

Прочитай официальную документацию. Выяви:

- Формат webhook payload (структура message/user/callback)
- Метод отправки ответа (какой endpoint, какие параметры)
- Лимиты (длина текста, размер attachments, кнопок per row, callback_data)
- Требования к авторизации

Если у платформы несколько способов реализовать одно и то же (формат кнопок, структура запроса, хранение id сообщения) — сверься с официальной документацией и соседними адаптерами, сравни варианты по корректности, лимитам и простоте и выбери лучший (`.agents/quality-standards.md`, раздел 2). Очевидно один правильный — сразу к каркасу.

### Шаг 2: Создай каркас — `src/plugins/platforms/<Name>/`

Скопируй структуру от аналогичной платформы (например, от Max):

```
<Name>/
├── Adapter.ts        # extends BasePlatform<TContent>
├── Button.ts         # buttonProcessing
├── Card.ts           # cardProcessing
├── Sound.ts          # soundProcessing
├── constants.ts      # T_<NAME> и платформенные константы (лимиты, форматы — как TG_CALLBACK_DATA_MAX_LENGTH в Telegram)
└── interfaces/
    └── I<Name>Platform.ts  # входящий формат updates
```

И отдельно (у `API/` есть собственные `constants.ts` — `getErrorMsg`/`getErrorToken` — и `interfaces/` для типов `I<Name>Api`; не забудь зарегистрировать новый Request в `src/plugins/platforms/API/index.ts`, иначе `umbot/plugins` его не увидит):

```
src/plugins/platforms/API/<Name>Request.ts  # HTTP клиент к API
```

### Шаг 3: Определи контракты

В `Adapter.ts` реализуй:

- `platformName` — короткий идентификатор (латиница, snake_case)
- `isVoice` + `static isVoice()` — ОБА. Поле — для экземпляра, static — для агрегаторов (`botPlatforms`/`voicePlatforms` фильтруют по static-методу, дефолт Base — `true`). Чат-платформа без static-переопределения не попадёт в `botPlatforms` и ошибочно попадёт в `voicePlatforms` — реальная ловушка регистрации.
- `limit` — платформенный rate limit (запросов/сек)
- `signatureName` — имя заголовка для проверки подписи входящего вебхука (если есть — иначе `undefined`; не путай с auth-заголовком исходящих API-запросов — например, у MAX подпись вебхука `x-max-bot-api-secret`, а `Authorization: <token>` — это auth исходящих запросов)
- `supportedEvents` — события `TEventType`, которые адаптер выставляет в `controller.eventType` (дефолт Base — `['message']`; список всех событий — `ALL_EVENT_TYPES` в `src/core/events.ts`). Обязателен с 3.1.0: `bot.addEvent` валидирует хендлеры по `supportedEvents` подключённых адаптеров.
- `init(appContext)` — запись токена и секретов в конфиг
- `isPlatformOnQuery(query, headers)` — детектор запроса этой платформы
- `setQueryData(query, controller)` — универсальный маппинг в BotController: ОБЯЗАН выставлять `controller.eventType` (`TEventType`) по типу апдейта; хендлеры `bot.addEvent` вызываются до команд именно по этому полю. ОБЯЗАН заполнять **`controller.chatId`** (адрес разговора: Telegram `chat.id`, VK `peer_id`, MAX `chat_id`) и **`controller.threadId`** для тредов — из них ядро строит ключ разговорной сессии (состояние группы/треда независимо) и `controller.messageRef`. В личном диалоге `chatId` равен `userId` или остаётся `null`. Не путай с `platformOptions.chatId` — это адресат проактивной отправки (`send`/`sendTo`), его адаптер не пишет
- `getContent(controller)` — формирование ответа в формате платформы
- `isCorrectQuery(query, headers, parsedQuery)` — проверка подписи (может переопределять Base). В `webhookHandle` первый аргумент — сырое тело строкой (для HMAC), третий — то же тело, уже разобранное ядром: подпись из тела бери оттуда, не вызывай `JSON.parse` второй раз

Опциональные методы адресации и «печатает» (реализуй, если API платформы умеет; без них операция честно бросает `BotUnsupportedError` или `sendTo` возвращает `null`):

- `getSentMessageId(result)` — id отправленного сообщения из ответа API (Telegram `result.message_id`, MAX `message.body.mid`, VK `response.message_id`); `checkSendResult()` сам кладёт его в `platformOptions.sentMessageId`, из которого `bot.sendTo()` собирает `IMessageRef`
- `editMessage(ref, controller)` — редактирование доставленного сообщения (`bot.editMessage()`)
- `deleteMessage(ref)` — удаление доставленного сообщения (`bot.deleteMessage()`)
- `sendTyping(controller)` — индикатор «печатает» (`bot.typing()` разово и «печатает» в `bot.streaming()`; действие живёт ~5 с — повторяет ядро, адаптеру достаточно одного показа). Адрес — `controller.chatId`, а где платформа не разделяет чаты — `controller.userId`. Верни `true`, только если платформа подтвердила показ; платформы без такого API (Viber, WeChat, Slack) наследуют дефолт Base `false`. Образцы: Telegram `sendChatAction`, VK `messages.setActivity`, MAX `POST /chats/{chatId}/actions` с `{"action":"typing_on"}` (метод `MaxRequest.sendAction`)
- `getBusyResponse()` — тело подтверждения для необработанного запроса (`turnConcurrency: 'drop'`/`'latest'`); переопределяй только если пустого `'ok'` платформе недостаточно

Отказы API платформы: там, где ты можешь классифицировать причину (HTTP-статус, код ошибки в теле), бросай типизированную ошибку — `platformErrorFromRequest(res, { platform, action })` по неуспешному `IRequestSend` или `new BotPlatformError(msg, { kind, platform, action, nativeCode, cause })` для платформ, чьи коды не сводятся к HTTP-статусу (Slack отвечает 200 + `{ok:false, error}`). `kind`: auth/permission/rate_limit/unsupported/network/bad_request/server; `retryable` считается автоматически. Не заменяй существующие `null`/`sendFailed`-пути на исключения — типизированные ошибки добавляются к новым операциям, а не мигрируют старые.

- `getQueryExample(query, userId, count, state)` — генерация примера входящего запроса. Не abstract, но переопределяется всеми встроенными адаптерами; без него платформа выпадает из `BotTest.simulate()` и консольного тестирования (`src/test.ts`)

⚠️ `setQueryData` и `getContent` не объявляй `async`, если внутри нечего ждать: возвращай значение, промис — только при сетевом вызове (контракт — `boolean | Promise<boolean>`, `TContent`). Образцы: `getContent` Telegram/VK/MAX/Viber отвечает `'ok'` синхронно без автоответа, VK подставляет имя пользователя из кэша синхронно. Каждый лишний async-метод — аллокации на каждом запросе. Тесты на такие методы пиши через `expect(await adapter.setQueryData(...))`, а не `.resolves` — он требует именно промис.

⚠️ Нюанс `Card.getCards(cardProcessing, controller)`: метод возвращает результат
`cardProcessing` как есть. Если твой `cardProcessing` асинхронный (Telegram, VK,
Alisa, Marusia, Max) — вызов обязан быть с `await`. Если синхронный (Viber,
SmartApp) — `await` не нужен. Определи это до написания `getContent` и не копируй
вызов из чужого адаптера вслепую.

⚠️ Лимиты и форматы проверяй по официальной документации платформы и заноси
подтверждённые факты в матрицу `AGENTS.md` (раздел 9) и в `.agents/platform-contracts.md` — прочитай его до начала работы, там контракты и прод-нюансы существующих платформ.

### Шаг 4: Пиши unit-тесты

В `tests/Platforms/<Name>/adapter.test.ts` необходимы:

- `setQueryData` корректно маппит query → controller field
- `isCorrectQuery` отклоняет невалидный payload
- `isCorrectQuery` пропускает валидный
- `getContent` формирует корректный формат платформы
- Кнопки преобразуются в формат платформы
- Пустые ответы обрабатываются без падения
- Негативные сценарии: невалидный payload, неверная подпись, ошибка/таймаут API
- Худший сценарий: неизвестное событие возвращает HTTP 200 и `skipAutoReply`, а не 5xx и не падение процесса

Обязательные тесты 3.1.0 (существующие наборы в `tests/Platforms/` — подключись к ним):

- Маппинг `controller.eventType` для каждого типа апдейта платформы (по образцу `tests/Platforms/eventType.test.ts`)
- Служебные/неизвестные события: `skipAutoReply = true` + HTTP 200, а не `false` из `setQueryData` (по образцу `tests/Platforms/serviceEvents.test.ts`)
- `getQueryExample` — payload для `BotTest.simulate` валиден для `setQueryData`
- Участие в общих контрактах: `tests/Platforms/platformContracts.test.ts`, `tests/Platforms/apiFacade.test.ts` — добавь свою платформу туда, где перечислены остальные

Обязательные тесты 3.2.0:

- `setQueryData` заполняет `controller.chatId` для группового апдейта и не искажает его для личного (по образцу `tests/Bot/conversationScope.test.ts`); для платформы с тредами — `controller.threadId`
- если реализованы capabilities: `getSentMessageId` извлекает id из ответа API, `editMessage`/`deleteMessage` вызывают правильный метод API с адресом из `IMessageRef` (по образцу `tests/Platforms/messageRef.test.ts`), unsupported-операция у платформы без метода бросает `BotUnsupportedError`
- если реализован `sendTyping`: вызов уходит в правильный endpoint с адресом чата и `true` при подтверждении платформы; без адреса чата (и у платформы, где `userId` не является адресом чата — MAX) — `false` без вызова API (по образцу `tests/Platforms/messageLifecycle.test.ts`, «MAX: индикатор печатает»)
- если адаптер бросает `BotPlatformError`: категория `kind` и `nativeCode` сохраняются (по образцу `tests/api/request/platformError.test.ts`)

### Шаг 5: Добавь регистрацию

- `src/plugins/index.ts` — экспорт `<Name>Adapter`, `T_<NAME>` и API-класса (`export * as <Name>Button from './platforms/<Name>/Button'` и т.п.)
- `src/plugins/platforms/adapters.ts` — добавь адаптер в список `adapters` (его используют `fullPlatforms`/`botPlatforms`/`voicePlatforms`)
- Если платформе нужен API-фасад (`controller.api`: `sendPhoto`, `answerCallback` и т.п.) — создай фабрику `make<Name>Api` в `src/plugins/platforms/<Name>/apiFacade.ts` (контракт `IControllerApi` из `src/controller`) и переопредели метод `createApi(controller)` в своём адаптере: ядро подключает фасад само через контракт `IPlatformAdapter`. Без переопределения фасад останется `null` и `api.can(...) === false` (базовая реализация `BasePlatform.createApi` возвращает `null`). Кейс диспетчера `switch` в `Base/apiFacade.ts` НЕ добавляй — ядро его больше не использует, там живут только встроенные платформы; добавь свою фабрику в реэкспорт `src/plugins/index.ts`, если хочешь дать её пользователю напрямую
- Env-токены: `AppContext` подхватывает `<NAME>_TOKEN` из `process.env` по жёсткому списку (фича 3.1.0) — новая платформа требует записи в `#readEnvFromProcess`/`applyEnvValue` (`src/core/AppContext.ts`), это правка ядра (`umbot-core-engineer`)
- Проверь, что нет конфликтов имен (T_X, T_Y) и дублирования констант

### Шаг 6: Обнови документацию

Обязательная часть задачи, не «потом» (AGENTS.md раздел 6):

- `src/docs/getting-started.md` — пример с новым адаптером
- `src/docs/platform-integration.md` — раздел платформы: токен, регистрация вебхука, поддерживаемые события, кнопки, карточки, лимиты; строка в таблице «Адресация сообщений» (sendTo/replyTo/editMessage/deleteMessage/sendTyping по платформам)
- `src/docs/platform-contract-comparison.md` — новая платформа в сравнительных таблицах
- `README.md` — добавь платформу в список поддерживаемых
- JSDoc класса адаптера — тег `@group Адаптеры платформ`, клиента API (`*Request`) — `@group API платформ`: без тега класс уйдёт из этих групп в общий список Classes на странице `umbot/plugins` (порядок групп — `groupOrder` в `typedoc.json`)
- AGENTS.md раздел 9 — строка в матрице (лимит текста, кнопки, типы карточек, подпись вебхука); неочевидные нюансы API — пункт в `.agents/platform-contracts.md`
- `CHANGELOG.md` — секция по правилам AGENTS.md раздела 6: `[Unreleased]` не использовать; писать в верхнюю невыпущенную секцию, а если её нет — спросить у пользователя версию и срок релиза
- Английская документация: соберётся из кэша `i18n/en/translations.json` — после правки русских страниц выполни `node scripts/i18n-docs.js export`, переведи блоки в `pending.md` по глоссарию и импортируй (`import`), иначе новые абзацы уйдут на английский сайт по-русски

### Шаг 7: Прогон верификации

```bash
npm run build
npm run test
npm run prettier
npm run lint
```

Все должны пройти. Если падает — чини, не скипай.

## Анти-паттерны — НЕ делай так

1. ❌ **Не импортируй из plugins/ в core/.** Платформа не должна менять ядро.
2. ❌ **Не пиши `any`**. Используй строгие интерфейсы. Если API возвращает unknown - narrow.
3. ❌ **Не добавляй в публичный API необоснованных параметров**. Если параметр нужен только тебе - это protected.
4. ❌ **Не делай async без ожидания**. Все `Promise` должны быть обработаны (и см. нюанс `getCards` выше), а метод без `await` внутри не объявляется `async` — см. нюанс про `setQueryData`/`getContent` в шаге 3.
5. ❌ **Не пиши тесты, зависящие от реальной сети.** Все fetch должны быть замоканы.
6. ❌ **Не обращайся к `button.options` без `?.`** (или `?? {}`). Компонент `Buttons` всегда его задаёт, но кнопка может прийти объектом, собранным вручную — TypeError в `getContent` даёт 500 платформе. Образцы: Telegram/VK/Max/Viber.
7. ❌ **Не вставляй payload в JSON платформы напрямую.** Используй `serializePlatformPayload` (сериализация с логированием несериализуемых значений) и `tryParse` из `src/plugins/platforms/Base/utils.ts`.
8. ❌ **Не отправляй запрос без проверки `_getOptions()`/attach.** `Request._getOptions()` возвращает `undefined` при ошибке attach — проверяй перед `fetch` (см. `Request.ts`).
9. ❌ **Не возвращай `false` из `setQueryData` для служебных событий.** На `5xx` платформы включают ретраи и отключают вебхук (Telegram повторяет апдейт бесконечно, VK отключает сервер) — такие события помечаются `skipAutoReply`, и ответ платформе всегда HTTP 200 (см. AGENTS.md, раздел 9).

## Ссылки

- Базовый класс: `src/plugins/platforms/Base/Base.ts`
- Хороший пример (простейший): `src/plugins/platforms/Max/Adapter.ts` (самый близкий по размеру — `Viber/Adapter.ts`, чуть меньше)
- Средняя сложность: `src/plugins/platforms/Viber/Adapter.ts`
- Сложный (со звуком и загрузкой): `src/plugins/platforms/Telegram/Adapter.ts`

## Критерии успеха

Ты закончил, когда:

1. ✅ Новый адаптер интегрируется через `bot.use(new <Name>Adapter(token))`
2. ✅ Все существующие тесты проходят (актуальное число проверяй через `npm run test`, не хардкодь)
3. ✅ Есть минимум 8 новых тестов на adapter (базовые 6 + eventType-маппинг + служебные события/skipAutoReply)
4. ✅ Документация обновлена (getting-started, platform-integration, platform-contract-comparison, README), AGENTS.md матрица платформ дополнена, CHANGELOG обновлён в правильную секцию (не `[Unreleased]`)
5. ✅ Линтер: 0 ошибок и 0 предупреждений
