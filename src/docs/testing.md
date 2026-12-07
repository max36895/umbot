# Тестирование проекта

## Тестирование на сервере

Перейти в [консоль разработчика](https://dialogs.yandex.ru/developer) и открыть вкладку тестирования.
Это актуально для Алисы. Для других платформ ссылка вставляется в соответствующую консоль разработчика.

## Локальное тестирование (рекомендуется)

**Не нужно разворачивать сервер для отладки!**

Для тестирования используется тот же код, что и для запуска.
С той лишь разницей, что нужно использовать класс `BotTest` вместо `Bot`.

```ts
import { BotTest } from 'umbot/test';
import { fullPlatforms } from 'umbot/plugins';

const bot = new BotTest();
bot.use(fullPlatforms); // регистрируем платформы — без этого test() не знает, какой формат использовать
await bot.test(); // запускает интерактивную консоль
```

Запуск будет выглядеть следующим образом:

```bash
npm run build && npm run start
# или напрямую собранный файл (стандартный CLI-проект кладёт код в dist/)
node ./dist/index.js
```

Откроется консоль с Вашим приложением. Для выхода из режима тестирования нужно:

1. Если навык в определённый момент ставит `isEnd = true` (завершение диалога) — дойдите в сценарии до этого места.
2. Вызвать команду exit.

#### Что происходит при `test()`

- При запуске `bot.test()` автоматически отправляется первое сообщение `'Привет'` (имитация старта сессии с
  `messageId === 0`).
- Дальше вы вводите текст вручную, бот отвечает так же, как ответил бы на реальной платформе.
- Выход — введите `exit` или закройте терминал. Также выход произойдёт автоматически, если бот выставил `isEnd = true`.
- `appMode` форсируется в `'dev'` (если явно не указан `strict_prod`).
- Обработка та же, что в продакшене, — вы тестируете реальную логику.

### Тестирование конкретной платформы

`BotTest` по умолчанию работает с «auto»-платформой: при вызове `test()` и `simulate()` без явного указания будет
использована **первая зарегистрированная** (при `fullPlatforms` это Алиса). Платформа, переданная в конструктор,
становится приоритетной для `test()`/`simulate()` — но сам адаптер всё равно нужно зарегистрировать через `bot.use(...)`.
Отдельная особенность `run()`: без явного `appType` он принудительно использует `'alisa'`, даже если в конструкторе
указана другая платформа, — передавайте `appType` явно: `bot.run('telegram', ...)`.

```ts
import { BotTest } from 'umbot/test';
import { fullPlatforms } from 'umbot/plugins';

// Приоритетная платформа — Telegram
const bot = new BotTest('telegram');
bot.use(fullPlatforms);
```

```ts
import { BotTest } from 'umbot/test';
import { fullPlatforms } from 'umbot/plugins';

// Приоритетная платформа — Алиса
const bot = new BotTest('alisa');
bot.use(fullPlatforms);
```

> Платформу для тестирования нужно зарегистрировать через `bot.use(...)` — иначе `BotTest` не найдёт её адаптер.

### Параметры тестирования

Объект `IBotTestParams` с настройками отображения результатов передаётся в метод `test()`:

| Параметр      | Тип     | По умолчанию | Описание                                          |
| ------------- | ------- | ------------ | ------------------------------------------------- |
| isShowResult  | boolean | false        | Отображать полный ответ платформы в формате JSON  |
| isShowStorage | boolean | false        | Отображать данные из хранилища (userData и state) |
| isShowTime    | boolean | true         | Отображать время выполнения запроса в мс          |

```ts
const bot = new BotTest();

// Расширенное тестирование с отображением всех данных
await bot.test({
    isShowResult: true, // Показать JSON-ответ платформы
    isShowStorage: true, // Показать данные пользователя и хранилища
    isShowTime: true, // Показать время выполнения
});
```

### Тестирование с настройкой платформы

```ts
import { BotTest } from 'umbot/test';
import { TelegramAdapter } from 'umbot/plugins';

const bot = new BotTest('telegram');

bot.use(new TelegramAdapter('your-token'));
bot.setPlatformParams({
    intents: [
        {
            name: 'greeting',
            slots: ['привет', 'здравствуйте'],
        },
    ],
});

bot.initBotController(MyController);

await bot.test({
    isShowResult: true,
    isShowStorage: true,
});
```

### Автоматизированное тестирование

`BotTest` можно использовать в unit-тестах для проверки логики:

```ts
import { BotTest } from 'umbot/test';
import { fullPlatforms } from 'umbot/plugins';
import { MyController } from './MyController';

describe('MyController', () => {
    it('should greet user', async () => {
        const bot = new BotTest();
        bot.use(fullPlatforms); // без зарегистрированной платформы run() бросит ошибку
        bot.initBotController(MyController);

        // Запуск обработки запроса. Важно: payload должен быть валидным для платформы —
        // адаптер проверяет структуру (например, Алиса требует session + request),
        // иначе setQueryData() вернёт false и запрос будет отклонён
        const result = await bot.run(
            'alisa',
            JSON.stringify({
                version: '1.0',
                session: { message_id: 0, user_id: 'test-user' },
                request: { command: 'привет', original_utterance: 'Привет' },
            }),
        );

        // Проверка результата — лучше проверять содержимое, а не только факт наличия
        expect(result).toBeDefined();
        expect(JSON.stringify(result)).toContain('Привет');
    });
});
```

### Симуляция запроса: `simulate()`

Вместо ручной сборки JSON-запроса платформы можно использовать `simulate()` — метод сам сгенерирует корректный payload для указанной платформы и вызовет `run()`:

```ts
import { BotTest } from 'umbot/test';
import { AlisaAdapter, T_ALISA } from 'umbot/plugins';

const bot = new BotTest();
bot.use(new AlisaAdapter());
bot.addCommand('start', ['привет'], (_, ctx) => {
    ctx.text = 'Привет!';
});

// Голосовая платформа: результатом будет готовый JSON-ответ платформы
const res = (await bot.simulate('привет', { platform: T_ALISA })) as {
    response: { text: string };
};
console.log(res.response.text); // 'Привет!'
```

Для чат-платформ (Telegram, VK, Viber, Max) `simulate()` включает `skipAutoReply`, поэтому
реальной отправки сообщения в API платформы не происходит — даже если токен не задан:

```ts
import { BotTest } from 'umbot/test';
import { TelegramAdapter, T_TELEGRAM } from 'umbot/plugins';

const bot = new BotTest();
bot.use(new TelegramAdapter('your-token'));
bot.addCommand('start', ['привет'], (_, ctx) => {
    ctx.text = 'Привет!';
});

// Для чат-платформ результат — 'ok' (отправка пропущена);
// текст ответа забирайте через withDetails
const details = await bot.simulate('привет', { platform: T_TELEGRAM, withDetails: true });
console.log(details.text); // 'Привет!'
```

Параметры `simulate(query, options)`:

| Параметр              | Тип                | По умолчанию                                         | Описание                                                |
| --------------------- | ------------------ | ---------------------------------------------------- | ------------------------------------------------------- |
| `query`               | `string`           | —                                                    | Текст пользователя                                      |
| `options.platform`    | `TAppType`         | платформа конструктора или первая зарегистрированная | Платформа, для которой генерируется запрос              |
| `options.userId`      | `string`           | `'test_user'`                                        | ID пользователя                                         |
| `options.count`       | `number`           | `0`                                                  | Номер сообщения (`0` — новый пользователь/сессия)       |
| `options.state`       | `object \| string` | `{}`                                                 | Предзаполненное состояние сессии                        |
| `options.withDetails` | `boolean`          | `false`                                              | Вернуть детали ответа: `{ result, text, tts, buttons }` |

Тип опций — `ISimulateOptions` (экспортируется из `umbot/test`) вместе с `captureOutgoing`
и `httpClient`, описанными ниже.

Метод возвращает тот же результат, что и `run()`: для голосовых платформ — JSON-ответ,
для чат-платформ — строку `'ok'`, так как отправка в API в режиме симуляции пропускается.

Опция `withDetails: true` возвращает `{ result, text, tts, buttons }` — текст, TTS и кнопки ответа
без обращения к контроллеру; кнопки — в универсальном виде (до конвертации в формат платформы):

```ts
const details = await bot.simulate('меню', { platform: T_TELEGRAM, withDetails: true });
expect(details.text).toBe('Выберите:');
expect(details.buttons.map((b) => b.title)).toEqual(['Вариант A', 'Вариант B']);
```

Для ассертов в формате конкретной платформы используйте
`buttons.getButtons(AlisaButton.buttonProcessing)` (или аналогичный processing-класс платформы) —
так тесты самого фреймворка проверяют платформенный вывод.

### Проверка исходящих запросов: `captureOutgoing`

`withDetails` показывает текст и кнопки, но не HTTP-запрос, который адаптер отправил в API платформы.
Для проверки отправки используйте `captureOutgoing: true`: метод снимает `skipAutoReply`, подменяет
`appContext.httpClient` на перехватчик и возвращает детали с массивом `outgoing`:

```ts
const details = await bot.simulate('меню', {
    platform: T_TELEGRAM,
    captureOutgoing: true,
});

expect(details.outgoing).toHaveLength(1);
const [request] = details.outgoing;
expect(request.url).toContain('sendMessage');
expect(request.method).toBe('POST');
const body = JSON.parse(request.body as string) as { chat_id: string; text: string };
expect(body.text).toBe('Выберите:');
```

- Возвращается `IBotTestOutgoingDetails`: как `IBotTestDetails`, но `outgoing` обязателен —
  без non-null assertion в тестах.
- Запросы не уходят в сеть: перехватчик отвечает универсальным успешным телом.
- Перехватываются только вызовы через `appContext.httpClient`; адаптер, который ходит глобальным
  `fetch` напрямую, не покрывается.
- Загрузка вложений по URL идёт отдельным транспортом и заглушкой `httpClient` не перехватывается.
  Чтобы `getAttachments(...).download()` и `sendDocument({ url })` не ходили в сеть, задайте
  `bot.getAppContext().attachmentHttpClient` с тестовым ответом.
- Если обработчик зависит от ответа API, передайте `httpClient` в опциях `simulate`:
  он задаёт ответы при `captureOutgoing: true`. Без него возвращается универсальный успешный
  ответ без идентификаторов сообщений. Для `sendTo`/`editMessage` и других зависимых операций
  задавайте реалистичные ответы платформы.
- `httpClient` и `skipAutoReply` восстанавливаются в `finally`, даже если обработчик упал.
- Для `fetch(Request, init)` учитываются параметры исходного Request и переопределения `init`.
  Тело из `init` сохраняется как есть; копия тела Request читается как текст, `FormData` или
  бинарный `Buffer`, исходный поток не расходуется.
- URL, заголовки и тело сохраняются без маскирования. Используйте тестовые токены и обезличенные
  payload; реальные записи нужно очистить перед сохранением в fixtures и snapshots.
- Одновременные перехваты на одном Bot отклоняются: для параллельных тестов создавайте разные Bot.

Перед каждым вызовом `simulate()` сбрасывает состояние контроллера, включая текст,
кнопки и `oldIntentName`. Для проверки сценария с состоянием используйте один
`userId` и передавайте `options.state` для платформ с хранением в состоянии
вебхука. Для сессии в памяти включите `isLocalStorage: true`, для хранения в БД
подключите DB-адаптер.

Сценарий на нескольких пользователей (игра, приглашение) проверяется чередованием `userId`. `simulate()` глушит только
ответ на входящее сообщение; `bot.send()` и `bot.broadcast()` пошли бы в API платформы, поэтому подмените их:

```ts
const send = jest.spyOn(bot, 'send').mockResolvedValue('ok');

await bot.simulate('играть', { platform: T_TELEGRAM, userId: 'anna' });
await bot.simulate('играть', { platform: T_TELEGRAM, userId: 'boris' }); // пара собралась

expect(send).toHaveBeenCalledWith('anna', expect.anything(), T_TELEGRAM); // первому игроку сообщили о сопернике
```

### Replay нескольких акторов и чатов

`replayConversation` из `umbot/test` последовательно передаёт native-события в `webhookEvent` обычного
`Bot`. Идентификаторы пользователя, чата, темы и доставки остаются в fixture: работают реальные
адаптер, форма, разговорное состояние и дедупликация callback/retry. Нового способа исполнения
handler нет. Для каждого независимого сценария создавайте и закрывайте свой Bot.

```ts
import { Bot } from 'umbot';
import { TelegramAdapter } from 'umbot/plugins';
import { replayConversation, type IReplayStep } from 'umbot/test';
import fixture from './fixtures/conversation.json'; // вымышленные акторы и чаты

jest.useFakeTimers({ doNotFake: ['performance', 'nextTick', 'setImmediate'] });
const bot = new Bot();
bot.setAppConfig({ isLocalStorage: true });
bot.use(new TelegramAdapter('test-token'));
// Зарегистрируйте команды и формы приложения на этом bot.
const steps: IReplayStep[] = fixture;
try {
    const results = await replayConversation(bot, steps, {
        // Только мок: ответ с message_id позволяет проверить reply/edit после отправки.
        httpClient: async () =>
            new Response(JSON.stringify({ ok: true, result: { message_id: 7 } })),
        beforeStep: (_step, index) => {
            // Тест управляет временем; библиотека не меняет глобальные часы сама.
            jest.setSystemTime(1_800_000_000_000 + index * 1000);
        },
        afterStep: (result) => {
            expect(result.response.statusCode).toBe(200);
            // Здесь также проверяют своё хранилище и побочные эффекты приложения.
        },
    });
    expect(results.at(-1)?.outgoing).toEqual([]); // повтор уже обработанного callback
} finally {
    await bot.close();
    jest.useRealTimers();
}
```

Шаг содержит `name`, `body`, необязательные `headers`, `clientIp`, `request: { method, url }` для ingress.
Результат — `{ name, response, outgoing }` для каждого шага; отрицательные HTTP-ответы тоже сохраняются.
`httpClient` обязателен и задаёт ответы API, включая ошибки: настоящий fetch передавать нельзя.
Сетевые вызовы мимо `appContext.httpClient` не перехватываются. При исключении в hook ошибка содержит имя
шага и исходную причину в `cause`; клиент восстанавливается в `finally`.

Fixture хранит только данные, поэтому его можно повторно запускать на новых Bot. Готовый тест репозитория
`tests/BotTest/replayConversation.test.ts` проверяет форму в чате A, сообщение того же актора в B,
другого актора в A, завершение формы, callback и его повтор. Он сравнивает адреса и тексты отправок,
сохранённые данные и отсутствие повторного прикладного эффекта. Часы контролирует Jest, ответы API — мок.
Это deterministic replay; недетерминированные ответы LLM требуют отдельной методики eval.

### Jest-тесты с полной настройкой

Более детальный пример с настройкой платформы и проверкой ответа:

```ts
import { BotTest } from 'umbot/test';
import { fullPlatforms, T_ALISA } from 'umbot/plugins';
import { MyController } from '../../src/controller/MyController';

describe('MyController', () => {
    let bot: BotTest;

    beforeAll(() => {
        bot = new BotTest();
        bot.use(fullPlatforms);
        bot.setAppConfig({ isLocalStorage: true });
        bot.setPlatformParams({
            welcome_text: 'Привет!',
            intents: [{ name: 'help', slots: ['помощь'] }],
        });
        bot.initBotController(MyController);
    });

    it('handles welcome', async () => {
        const result = await bot.run(
            T_ALISA,
            JSON.stringify({
                version: '1.0',
                session: { message_id: 0, user_id: 'test-user' },
                request: { command: 'привет', original_utterance: 'Привет' },
            }),
        );
        expect(result).toBeDefined();
    });

    it('handles help command', async () => {
        const result = await bot.run(
            T_ALISA,
            JSON.stringify({
                version: '1.0',
                session: { message_id: 1, user_id: 'test-user' },
                request: { command: 'помощь', original_utterance: 'Помощь' },
            }),
        );
        expect(result).toBeDefined();
    });
});
```

### Моки: HTTP-клиент и файловая БД

Чтобы тесты не ходили в сеть и не трогали диск, подмените HTTP-клиент контекста и чтение файлов `FileAdapter`:

```ts
import { BotTest } from 'umbot/test';
import { fullPlatforms, FileAdapter } from 'umbot/plugins';

const bot = new BotTest();
bot.use(fullPlatforms);

// Мок HTTP-клиента: запросы к API платформ и внешним сервисам не уходят в сеть
bot.getAppContext().httpClient = (): Promise<Response> =>
    Promise.resolve(new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 }));

// Мок файловой БД: таблицы читаются из памяти, а не с диска
const tables: Record<string, Record<string, Record<string, unknown>>> = { UsersData: {} };
const adapter = new FileAdapter();
adapter.getFileData = (tableName) => {
    const data = (tables[tableName] ??= {});
    adapter.setCachedFileData(tableName, { data, version: Date.now(), isFileRead: true });
    return data;
};
bot.use(adapter);
```

### BotTest vs run() — что выбрать?

| Способ                           | Когда использовать                         | Что получаете                                               |
| -------------------------------- | ------------------------------------------ | ----------------------------------------------------------- |
| `bot.test()`                     | Интерактивная отладка в консоли            | Диалог в реальном времени, вводите текст руками             |
| `bot.run(appType, content)`      | Автоматизированные тесты (Jest)            | Программный доступ к результату, можно проверять assertions |
| `bot.setContent()` + `bot.run()` | Тестирование с предустановленным контентом | Удобно для повторяющихся тестов                             |

**Рекомендация:** используйте `bot.run()` для Jest-тестов — это даёт полный контроль над входящими данными и возможность проверять результат.

### Выход из тестирования

Из режима тестирования можно выйти двумя способами:

1. Введите `exit` в консоли
2. Если контроллер установил `this.isEnd = true`, диалог завершится автоматически

### Отображаемая информация

В зависимости от параметров, `BotTest` выводит:

- **Ответ**: текстовый ответ приложения (для голосовых платформ — `response.text`, для чат-ботов — `text`)
- **Ответ в формате платформы** (при `isShowResult: true`): полный JSON-ответ
- **Данные в базе** (при `isShowStorage: true`): содержимое `userData` и `state`
- **Время выполнения** (при `isShowTime: true`): время обработки запроса в миллисекундах

## Идеально для

- Отладки логики
- Замеров скорости
- Автоматизированных unit-тестов

## Conformance kit внешнего адаптера (3.2)

`runAdapterConformance(suite)` из `umbot/test` возвращает JSON-отчёт `passed`, `failed`,
`skipped`, `capabilities`. Типы suite/fixtures/request/report/capabilities и
`TConformanceScenario` экспортируются из той же точки входа.

```ts
import { runAdapterConformance } from 'umbot/test';
const report = await runAdapterConformance({
    adapter: new MyAdapter('test-token'),
    createAdapter: () => new MyAdapter('test-token'),
    fixtures: { text: { body: JSON.stringify(validUpdate) } },
});
if (report.failed.length) throw new Error(JSON.stringify(report.failed));
```

Передавайте `createAdapter` для нового экземпляра на каждый сценарий с init/destroy.
`capabilities` снимаются с первого инициализированного экземпляра, до его `destroy`.
Даже при `scenarios: []` kit инициализирует и закрывает экземпляр для отчёта.
Проверки обнаружения платформы, ingress, подписи и голосового timeout используют
инициализированный экземпляр: настройки из `init` доступны как в обычном pipeline.
`runAdapterConformance` выводит тип payload из адаптера. Для явно типизированной переменной
suite можно указать `IAdapterConformanceSuite<MyPayload>`; значение по умолчанию — `unknown`.
Каждый прогон изолирует контроллеры; параллельные suite не разделяют состояние.
Сценарий `batch-retry` проверяет завершение HTTP-ответа, учитывает статус отказа из
`getRetryResponse` и подтверждения 2xx, затем проверяет повтор только неуспешного события.
`getRetryResponse` вызывается конвейером обработки; kit записывает его результат для проверки.
Kit использует моки HTTP-входа и глушит автоответ контроллера. Сетевые вызовы внутри
`setQueryData`/init адаптера должен замокать сам пакет; без этого offline-режим не гарантируется.
Фикстуры `badSignature` и `missingSignature` проверяют 401/403 без handler;
`serviceEvent` — 200 без handler; `group` — заполненный chatId; `batch` — конверт и eventCount.
Доступны обнаружение платформы, private-text, signature, group-chat, service-events,
duplicate-delivery, duplicate-in-flight, duplicate-takeover, batch, batch-retry, batch-order,
shutdown-batch, ack-queue-modes, unsupported-ui, shutdown-drain. Для batch-retry/order
нужны минимум три события; немедленный ack не обещает takeover после ошибки.
Неприменимые сценарии отмечаются skipped: пустой failed не означает полное покрытие API платформы.

В CI внешнего пакета отдельно запускайте `tsc --noEmit` против установленного umbot 3.2:
используйте только публичные импорты umbot/umbot/plugins/umbot/test. В репозитории этот
контракт проверяет `tests/helpers/typecheck.ts`: он компилирует проект-потребитель против
собранных деклараций. Фикстуры и примеры покрывают используемый ими набор символов; изменение
или удаление символа вне этого набора фиксируется ревью диффа, а не компилятором.
Live smoke запускается отдельно с тестовым workspace платформы и секретами из окружения.

## Проверка диагностики

Диагностика выключена и в BotTest. Включите `diagnostics.enabled:true`, подпишитесь
через `onDiagnostic` / `onError`; `requestIdFactory` задаёт детерминированные ID.
Перед проверкой асинхронных хуков дождитесь `close()`. Подробности — [Диагностика](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/diagnostics).
