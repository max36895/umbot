# Тестирование проекта

Приложение можно проверить до публикации: отправить реплику, посмотреть ответ, пройти форму и
повторить сценарий с несколькими пользователями — без сервера, реальных токенов и публикации
приложения. `umbot/test` проводит запрос по тому же core-конвейеру, что и рабочий вебхук: адаптер разбирает
данные платформы, диспетчер ищет команду, контроллер сохраняет `userData`. HTTP-ingress и
дедупликация доставки в этом пути не участвуют — для них есть `replayConversation`. Поэтому локальная
проверка находит ошибки в командах, состоянии и адаптерах до того, как их увидит пользователь.
`BotTest` — наследник `Bot` с методами локального запуска, поэтому `use()`, `addCommand()` и
`setAppConfig()` в тесте настраиваются так же, как в приложении.

Инструменты решают разные задачи и дополняют друг друга. `BotTest.test()` открывает диалог в
терминале — это самый быстрый способ убедиться, что команда вызывается и адаптер отвечает.
`BotTest.simulate()` выполняет один запрос из кода и подходит для Jest: он сам собирает запрос в
формате платформы. `replayConversation()` воспроизводит последовательность настоящих вебхуков, когда
важны несколько акторов, чатов и повторы доставки. `runAdapterConformance()` проверяет контракт
платформенного адаптера. Доставку в реальном мессенджере и внешний вид ответа проверяйте отдельно,
в консоли разработчика платформы (например, в
[Яндекс Диалогах](https://dialogs.yandex.ru/developer)): локальный тест подтверждает ответ
приложения, но не работу API платформы.

## Содержание

- [Интерактивный диалог](#интерактивный-диалог)
- [Автоматические проверки: `simulate()` и `run()`](#автоматические-проверки-simulate-и-run)
    - [Проверка исходящих запросов: `captureOutgoing`](#проверка-исходящих-запросов-captureoutgoing)
    - [Ручной payload: `run()`](#ручной-payload-run)
    - [Состояние между запросами](#состояние-между-запросами)
    - [Сеть и хранилище в тесте](#сеть-и-хранилище-в-тесте)
    - [Что выбрать](#что-выбрать)
- [Replay нескольких акторов и чатов](#replay-нескольких-акторов-и-чатов)
- [Conformance kit внешнего адаптера (3.2)](#conformance-kit-внешнего-адаптера-32)
- [Проверка диагностики](#проверка-диагностики)
- [Справочник экспортов](#справочник-экспортов)

## Интерактивный диалог

`BotTest.test()` открывает диалог в терминале: приложение получает реплику в формате выбранной
платформы и отвечает так же, как ответило бы в мессенджере. Пересобирать проект между репликами
не нужно: можно сразу проверить, вызвалась ли команда и что вернул адаптер.

Сохраните пример как `src/test-bot.ts` в TypeScript-проекте. Подключите те же команды и адаптеры,
которые используете в основном приложении.

```ts
import { AlisaAdapter } from 'umbot/plugins';
import { BotTest } from 'umbot/test';

async function main(): Promise<void> {
    const bot = new BotTest().use(new AlisaAdapter());

    try {
        bot.addCommand('hello', ['привет'], (_, ctx) => {
            // Ответ уйдёт в JSON голосовой платформы так же, как в рабочем вебхуке.
            ctx.text = 'Привет! Скажите «помощь», чтобы продолжить.';
        });
        bot.addCommand('help', ['помощь'], (_, ctx) => {
            ctx.text = 'Я отвечаю прямо в терминале.';
        });

        await bot.test();
    } finally {
        // close() дожидается принятых запросов и сбрасывает отложенные записи.
        await bot.close();
    }
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
```

```bash
npm run build
node dist/test-bot.js
```

Приложение поздоровается: `test()` сам отправляет первое сообщение `'Привет'`, чтобы имитировать
старт сессии с `messageId === 0`. Введите `помощь` и проверьте ответ «Я отвечаю прямо в
терминале». Команда `exit` или конец потока ввода (EOF) завершает сеанс.

Для сценария из файла направьте его в стандартный ввод, например `node dist/test-bot.js < replies.txt`
в оболочке с перенаправлением ввода. `test()` обработает строки по порядку, включая пустые строки
и последнюю строку без перевода строки.

Сеанс также заканчивается, когда контроллер выставляет `isEnd = true`: `test()` допечатает текущий
ответ и остановится. В терминале сеанс можно закончить через Ctrl+C.

На каждом ходе `test()` включает `skipAutoReply`, иначе адаптер чат-платформы отправлял бы ответ в
реальный API прямо из консольного диалога. В консоль печатается текст контроллера, а у голосовых
платформ — `text` или `tts` из готового JSON-ответа. Реальную отправку проверяет
`captureOutgoing`, о нём ниже.

`test()` переключает `prod` в `dev` и сохраняет `strict_prod`, в том числе выбранный по
`NODE_ENV=production`. `simulate()` и `run()` используют текущий режим. Чтобы явно задать режим
проверки слотов, вызовите `setAppMode()` до регистрации команд.

Настройки отображения передаются в `test()` и описаны типом `IBotTestParams`:

| Параметр        | Тип     | По умолчанию | Описание                                          |
| --------------- | ------- | ------------ | ------------------------------------------------- |
| `isShowResult`  | boolean | false        | Отображать полный ответ платформы в формате JSON  |
| `isShowStorage` | boolean | false        | Отображать данные из хранилища (userData и state) |
| `isShowTime`    | boolean | true         | Отображать время выполнения запроса в мс          |

```ts
await bot.test({
    isShowResult: true, // Видно, что именно вернул адаптер, а не только текст ответа.
    isShowStorage: true, // Видно, что сохранилось в userData и state после хода.
    isShowTime: true, // Время в миллисекундах; включено по умолчанию.
});
```

Платформа, переданная в конструктор, — значение по умолчанию для `test()` и `simulate()`; явный
`options.platform` в `simulate()` важнее. `BotTest` берёт
адаптер из контекста приложения: конструктор только выбирает платформу, а сам адаптер должен быть
в `bot.use(...)`. Без явной платформы берётся первая зарегистрированная: при `fullPlatforms` это
Алиса.

<a id="автоматические-проверки-simulate-и-run"></a>

## Автоматические проверки: `simulate()` и `run()`

Терминал удобен, пока реплики вводит человек. В Jest ввода нет: тест должен сам подать запрос и
проверить ответ. Для этого `simulate()` собирает корректный payload через `getQueryExample()`
адаптера и вызывает `run()`. Собирать JSON вручную приходится только для запроса, который
`simulate()` не умеет строить.

Стандартный запрос Маруси моделирует устройство с экраном, поэтому `simulate()` включает в ответ
добавленные кнопки и карточку. Для сценария без экрана передайте свой запрос через `run()`.

Для голосовой платформы результатом будет готовый JSON-ответ платформы:

```ts
import { AlisaAdapter, T_ALISA } from 'umbot/plugins';
import { BotTest } from 'umbot/test';

async function main(): Promise<void> {
    const bot = new BotTest();
    // Без зарегистрированного адаптера simulate() не найдёт платформу.
    bot.use(new AlisaAdapter());
    bot.addCommand('start', ['привет'], (_, ctx) => {
        ctx.text = 'Привет!';
    });

    try {
        // Запрос собран в формате Алисы: session, request и state уже на месте.
        const res = (await bot.simulate('привет', { platform: T_ALISA })) as {
            response: { text: string };
        };
        console.log(res.response.text); // 'Привет!'
    } finally {
        await bot.close();
    }
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
```

У чат-платформ (Telegram, VK, Viber, MAX) ответ уходит отдельным вызовом API, а вебхуку достаточно
вернуть `'ok'`. `simulate()` включает `skipAutoReply`, поэтому реальной отправки не происходит
даже без токена, а результатом будет `'ok'`. Текст, TTS и кнопки такого ответа забирайте через
`withDetails`:

```ts
import { T_TELEGRAM } from 'umbot/plugins';
import type { BotTest } from 'umbot/test';

async function checkMenu(bot: BotTest): Promise<void> {
    const details = await bot.simulate('меню', { platform: T_TELEGRAM, withDetails: true });

    // Текст проверяем до конвертации в формат платформы.
    expect(details.text).toBe('Выберите:');
    // Кнопки приходят в универсальном виде: заголовок есть у любой платформы.
    expect(details.buttons.map(({ title }) => title)).toEqual(['Вариант A', 'Вариант B']);
}
```

Если нужен платформенный JSON, а не универсальные кнопки, передайте процессор платформы в
`buttons.getButtons(...)`, например `AlisaButton.buttonProcessing`: так тесты самого фреймворка
проверяют готовый вывод адаптера.

Если платформы нет в контексте приложения, `simulate()` выбрасывает исключение с подсказкой
зарегистрировать адаптер. Это первое, что стоит проверить, если тест падает с ошибкой «платформа
не зарегистрирована».

Параметры `simulate(query, options)`:

| Параметр                  | Тип                | По умолчанию                                         | Описание                                                |
| ------------------------- | ------------------ | ---------------------------------------------------- | ------------------------------------------------------- |
| `query`                   | `string`           | —                                                    | Текст пользователя                                      |
| `options.platform`        | `TAppType`         | платформа конструктора или первая зарегистрированная | Платформа, для которой генерируется запрос              |
| `options.userId`          | `string`           | `'test_user'`                                        | ID пользователя                                         |
| `options.count`           | `number`           | `0`                                                  | Номер сообщения (`0` — новый пользователь/сессия)       |
| `options.state`           | `object \| string` | `{}`                                                 | Предзаполненное состояние сессии                        |
| `options.withDetails`     | `boolean`          | `false`                                              | Вернуть детали ответа: `{ result, text, tts, buttons }` |
| `options.captureOutgoing` | `boolean`          | `false`                                              | Перехватить исходящие HTTP-запросы в `outgoing`         |
| `options.httpClient`      | `THttpClient`      | универсальный успешный ответ                         | Ответы API при `captureOutgoing`                        |

Опции платформы, пользователя, состояния, `withDetails` и перехвата описаны типом `ISimulateOptions`
из `umbot/test`. `withDetails` меняет тип возвращаемого значения, поэтому дополнительно объявлен в
перегрузках `simulate()`: передавайте его в том же объекте, и TypeScript выведет `IBotTestDetails`.

Вместе с `captureOutgoing` возвращается `IBotTestOutgoingDetails` — те же детали плюс обязательный
список запросов. Обе опции можно передать одновременно: в деталях будут и текст с кнопками, и
перехваченные запросы.

<a id="проверка-исходящих-запросов-captureoutgoing"></a>

### Проверка исходящих запросов: `captureOutgoing`

`withDetails` показывает текст и кнопки, но не HTTP-запрос, который адаптер отправил в API
платформы. У чат-платформ проверять нужно именно его: неверный `chat_id`, потерянная клавиатура
или лишний вызов видны только в теле запроса. Для этого передайте `captureOutgoing: true`.
`simulate()` снимет `skipAutoReply`, подменит `appContext.httpClient` на перехватчик и вернёт
детали с массивом `outgoing`.

```ts
import { T_TELEGRAM } from 'umbot/plugins';
import type { BotTest } from 'umbot/test';

async function checkMenuDelivery(bot: BotTest): Promise<void> {
    const { outgoing } = await bot.simulate('меню', {
        platform: T_TELEGRAM,
        captureOutgoing: true,
    });

    // Одна команда — один вызов sendMessage.
    expect(outgoing).toHaveLength(1);
    const [request] = outgoing;
    if (!request) throw new Error('Вызов API не перехвачен');

    expect(request.url).toContain('sendMessage');
    expect(request.method).toBe('POST');

    // Тело проверяем целиком: в нём адресат, текст и клавиатура.
    if (typeof request.body === 'string') {
        expect(JSON.parse(request.body)).toMatchObject({ text: 'Выберите:' });
    }
}
```

- Возвращается `IBotTestOutgoingDetails`: как `IBotTestDetails`, но `outgoing` в нём обязателен —
  TypeScript не заставит проверять его на null.
- Перехватываются только вызовы через `appContext.httpClient`; адаптер, который ходит глобальным
  `fetch` напрямую, не покрывается. Сами запросы в сеть не уходят: перехватчик отвечает
  универсальным успешным телом.
- Для `fetch(Request, init)` учитываются параметры исходного Request и переопределения `init`.
  Тело из `init` сохраняется как есть; копия тела Request читается как текст, `FormData` или
  бинарный `Buffer`, исходный поток не расходуется.
- Если обработчику нужен ответ API (например, `message_id` для `sendTo` или `editMessage`),
  передайте `httpClient` в опциях `simulate()`: при `captureOutgoing` он задаёт ответы платформы.
  По умолчанию заглушка возвращает успешный ответ. Для одиночной отправки VK она подставляет
  ID `1`, чтобы отправленное сообщение попало в историю. Для рассылки или разных ID задайте `httpClient`.
- `httpClient` и `skipAutoReply` восстанавливаются в `finally`, даже если обработчик упал.
- Загрузка вложений по URL идёт через отдельный транспорт и заглушкой `httpClient` не
  перехватывается. Чтобы `getAttachments(ctx)[0]?.download()` и `sendDocument(ctx, { url, size })` не ходили в
  сеть, задайте `bot.getAppContext().attachmentHttpClient` с тестовым ответом.
- URL, заголовки и тело сохраняются без маскирования. Используйте тестовые токены и обезличенные
  payload; реальные записи нужно очистить перед сохранением в фикстуры и снимки.
- Запускать два перехвата на одном Bot одновременно нельзя: для параллельных тестов создавайте
  разные Bot.

<a id="ручной-payload-run"></a>

### Ручной payload: `run()`

`simulate()` покрывает типовые реплики. Когда нужен запрос, который он не может собрать
(нестандартное обновление, точный JSON из журнала платформы), передайте payload в `run()`. Адаптер
всё равно проверяет структуру: при неверном payload `setQueryData()` вернёт `false`, и `run()`
отклонит промис с `BotBadRequestError`. Так тест проверяет не только ответ, но и формат входа.

```ts
import { BotController } from 'umbot';
import { T_ALISA, fullPlatforms } from 'umbot/plugins';
import { BotTest } from 'umbot/test';

// Контроллер приложения; команды регистрируются в тесте ниже.
class CoffeeController extends BotController {
    action(): void {
        // Вся логика — в зарегистрированных командах.
    }
}

describe('CoffeeController', () => {
    it('отвечает на приветствие', async () => {
        const bot = new BotTest();
        bot.setLogger({ log: () => {}, warn: () => {}, error: () => {} });
        // Без зарегистрированного адаптера run() не определит платформу.
        bot.use(fullPlatforms);
        bot.initBotController(CoffeeController);
        bot.addCommand('hello', ['привет'], (_, ctx) => {
            ctx.text = 'Привет!';
        });

        try {
            const result = await bot.run(
                T_ALISA,
                JSON.stringify({
                    version: '1.0',
                    session: { message_id: 0, user_id: 'test-user' },
                    request: { command: 'привет', original_utterance: 'Привет' },
                }),
            );

            // Проверяйте содержимое, а не только факт наличия ответа.
            expect(JSON.stringify(result)).toContain('Привет');
        } finally {
            await bot.close();
        }
    });
});
```

`run(appType, content, auth?, clientIp?)` принимает JSON-строку, объект или `null`; `auth` —
авторизационный токен пользователя (`TBotAuth`), `clientIp` — IP клиента для middleware вроде
`ipFilter`. Алиса требует поля `session` и `request`, поэтому payload без них отклоняется. Если
контент готовится заранее, `bot.setContent(content)` сохраняет его: следующий `bot.run(appType)`
без второго аргумента использует сохранённое значение.

`BotTest.run()` без явного `appType` принудительно использует `alisa`, даже если в конструкторе
указана другая платформа. Поэтому в тестах чат-платформ передавайте платформу явно:
`bot.run('telegram', ...)`.

### Состояние между запросами

`simulate()` выполняет один запрос на одном Bot. Перед каждым вызовом он очищает контроллер: текст,
кнопки, идентификаторы и активный шаг. `userData` заново загружается из хранилища, поэтому сценарий
с продолжением — регистрация, форма, игра — сработает, только если состояние пережило предыдущий
запрос.

Для чат-платформы включите `isLocalStorage: true`, чтобы `userData` сохранялся между запросами.
Без DB-адаптера он живёт в памяти процесса (по умолчанию до 10 000 разговоров и 24 часа с последнего
запроса), и следующий `simulate()` с тем же `userId` продолжит сценарий. Для платформ, которые
присылают состояние в вебхуке, передавайте его в `options.state` — `getQueryExample()` положит его
в запрос. DB-адаптер тоже подходит: состояние переживёт перезапуск, а с `MongoAdapter` будет общим
для нескольких процессов.

```ts
import { TelegramAdapter, T_TELEGRAM } from 'umbot/plugins';
import { BotTest } from 'umbot/test';

async function checkSteps(): Promise<void> {
    const bot = new BotTest();
    bot.setLogger({ log: () => {}, warn: () => {}, error: () => {} });
    bot.use(new TelegramAdapter('test-token'));
    // userData между запросами хранится в памяти процесса.
    bot.setAppConfig({ isLocalStorage: true });
    bot.addCommand('go', ['go'], (_, ctx) => {
        ctx.text = 'команда';
        ctx.thisIntentName = 'step_two';
    });
    bot.addStep('step_two', (ctx) => {
        ctx.text = 'шаг-два';
    });

    try {
        const first = await bot.simulate('go', { platform: T_TELEGRAM, withDetails: true });
        expect(first.text).toBe('команда');

        // Активный шаг взят из userData предыдущего запроса.
        const second = await bot.simulate('go', { platform: T_TELEGRAM, withDetails: true });
        expect(second.text).toBe('шаг-два');
    } finally {
        await bot.close();
    }
}
```

Сценарий на нескольких пользователей проверяется чередованием `userId`. `simulate()` отключает
только автоответ на входящее сообщение. `bot.send()` и `bot.broadcast()` пошли бы в API платформы,
поэтому подмените их:

```ts
import { T_TELEGRAM } from 'umbot/plugins';
import type { BotTest } from 'umbot/test';

async function checkMatchmaking(bot: BotTest): Promise<void> {
    const send = jest.spyOn(bot, 'send').mockResolvedValue('ok');

    try {
        await bot.simulate('играть', { platform: T_TELEGRAM, userId: 'anna' });
        await bot.simulate('играть', { platform: T_TELEGRAM, userId: 'boris' });
        expect(send).toHaveBeenCalledWith('anna', expect.anything(), T_TELEGRAM);
    } finally {
        send.mockRestore();
    }
}
```

### Сеть и хранилище в тесте

Тест не должен зависеть от сети и файлов проекта: иначе он сломается при недоступности API
платформы, а параллельные прогоны затрут данные друг друга.

`simulate()` без `captureOutgoing` в сеть не ходит. Но если тест вызывает `bot.send()`,
`bot.broadcast()` или ваш код обращается к внешнему сервису, подмените HTTP-клиент контекста: им
пользуется весь фреймворк, поэтому одна подмена закрывает и API платформ, и внешние вызовы.

```ts
import { BotTest } from 'umbot/test';
import { fullPlatforms } from 'umbot/plugins';

const bot = new BotTest();
bot.setLogger({ log: () => {}, warn: () => {}, error: () => {} });
bot.use(fullPlatforms);

// Клиент отвечает без соединения с сетью. Если код ждёт message_id,
// верните его в result — иначе зависимые операции получат пустой ответ.
bot.getAppContext().httpClient = (): Promise<Response> =>
    Promise.resolve(new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 }));
```

Если база данных в тесте не проверяется, не подключайте её: с `isLocalStorage: true` и без
DB-адаптера `userData` живёт в памяти процесса и не оставляет файлов. Если проверяется сам
`FileAdapter`, направьте его во временную папку. Иначе тесты будут читать и перезаписывать `json/`
в корне проекта, а параллельные прогоны затрут данные друг друга.

```ts
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileAdapter, fullPlatforms } from 'umbot/plugins';
import { BotTest } from 'umbot/test';

const dir = mkdtempSync(join(tmpdir(), 'umbot-test-'));
const bot = new BotTest();
// Таблицы и журналы уходят во временную папку, а не в json/ проекта.
bot.setAppConfig({ json: dir, error_log: dir });
bot.use(fullPlatforms);
bot.use(new FileAdapter());
```

`FileAdapter` пишет лениво и сбрасывает остаток в `close()`. Дожидайтесь `await bot.close()` до
удаления папки, иначе отложенная запись пересоздаст файлы после очистки.

Скачивание вложений идёт не через `httpClient`, а через `appContext.attachmentHttpClient`. Если тест
вызывает `getAttachments(ctx)[0]?.download()` или `sendDocument(ctx, { url, size })`, задайте заглушку и там.

```ts
// В том же тесте, где создан bot: тот же контракт, что у httpClient,
// но только для загрузки файлов.
bot.getAppContext().attachmentHttpClient = (): Promise<Response> =>
    Promise.resolve(new Response('file', { status: 200 }));
```

### Что выбрать

| Способ                                        | Когда использовать                   | Что получаете                                                    |
| --------------------------------------------- | ------------------------------------ | ---------------------------------------------------------------- |
| `bot.test()`                                  | Интерактивная отладка в консоли      | Диалог в реальном времени, вводите текст руками                  |
| `bot.simulate(query, options)`                | Автоматизированные тесты (Jest)      | Автоматически собранный запрос и детали ответа                   |
| `bot.run(appType, content, auth?, clientIp?)` | Нестандартный запрос или точный JSON | Полный контроль над входящими данными, авторизацией и IP клиента |

Для Jest по умолчанию берите `simulate()`: он не требует собирать payload вручную и позволяет
проверить текст, кнопки и исходящие запросы. `run()` нужен, когда важна конкретная структура
запроса.

## Replay нескольких акторов и чатов

`simulate()` проверяет одну реплику на одном Bot. Но некоторые сценарии одним запросом не проверить:
несколько пользователей в разных чатах, продолжение формы с сохранённым состоянием, повторная
доставка одного и того же обновления. Для них нужны настоящие вебхуки. `replayConversation()` из
`umbot/test` последовательно передаёт native-события в `webhookEvent` обычного `Bot`. Работают
реальные адаптер, форма, разговорное состояние и дедупликация callback/retry — отдельного «тестового
режима» нет.

```ts
import { Bot } from 'umbot';
import { TelegramAdapter } from 'umbot/plugins';
import { replayConversation, type IReplayStep } from 'umbot/test';

// Обновление Telegram; идентификаторы и тексты только вымышленные.
function update(userId: number, chatId: number, updateId: number, text: string): object {
    return {
        update_id: updateId,
        message: {
            message_id: updateId,
            from: { id: userId, is_bot: false, first_name: 'Тест' },
            chat: { id: chatId, type: 'private' },
            date: 1_800_000_000,
            text,
        },
    };
}

it('изолирует акторов и отбрасывает повторную доставку', async () => {
    const bot = new Bot();
    // Журнал в тесте не нужен; userData между шагами — в памяти процесса.
    bot.setLogger({ log: () => {}, warn: () => {}, error: () => {} });
    bot.setAppConfig({ isLocalStorage: true });
    bot.use(new TelegramAdapter('test-token'));
    bot.addCommand('hello', ['привет'], (_, ctx) => {
        ctx.text = `Привет, ${String(ctx.userId)}!`;
    });

    const steps: IReplayStep[] = [
        { name: 'Анна', body: JSON.stringify(update(1, 10, 1, 'привет')) },
        { name: 'Борис', body: JSON.stringify(update(2, 20, 2, 'привет')) },
        // Платформа повторила первое обновление: тот же update_id.
        { name: 'повтор Анны', body: JSON.stringify(update(1, 10, 1, 'привет')) },
    ];

    try {
        const results = await replayConversation(bot, steps, {
            // Ответы API задаёт тест; настоящий fetch передавать нельзя.
            httpClient: async () =>
                new Response(JSON.stringify({ ok: true, result: { message_id: 7 } })),
            afterStep: (result) => {
                expect(result.response.statusCode).toBe(200);
            },
        });

        // У повтора исходящих нет: дедупликация вернула сохранённый ответ.
        expect(results[2]?.outgoing).toEqual([]);
    } finally {
        await bot.close();
    }
});
```

Шаг содержит `name`, `body`, необязательные `headers`, `clientIp` и `request: { method, url }` для
ingress. Результат — `{ name, response, outgoing }` для каждого шага; отрицательные HTTP-ответы
тоже сохраняются.

`beforeStep` получает шаг и его индекс, `afterStep` — результат шага и индекс: в них переводят
fake-часы и проверяют ответ, хранилище и прикладные эффекты. `httpClient` обязателен и задаёт
ответы API, включая ошибки: настоящий fetch передавать нельзя. Сетевые вызовы мимо
`appContext.httpClient` не перехватываются.

При исключении в hook ошибка содержит имя шага и исходную причину в `cause`; клиент
восстанавливается в `finally`. Параллельные replay на одном Bot отклоняются: для независимых
сценариев создавайте и закрывайте свой Bot.

Фикстура хранит только данные, поэтому её можно повторять на новых Bot. Готовый тест репозитория
`tests/BotTest/replayConversation.test.ts` проверяет форму в чате A, сообщение того же актора в B,
другого актора в A, завершение формы, callback и его повтор. Он сравнивает адреса и тексты
отправок, сохранённые данные и отсутствие повторного прикладного эффекта. Часы контролирует Jest,
ответы API — мок. Это deterministic replay; недетерминированные ответы LLM требуют отдельной
методики eval.

## Conformance kit внешнего адаптера (3.2)

Все инструменты выше проверяют приложение. Если вы пишете свой платформенный адаптер, отдельно
проверяется его контракт: распознаёт ли он запрос, отклоняет ли неверную подпись, различает ли
автора и чат, отбрасывает ли повторную доставку. `runAdapterConformance()` из `umbot/test`
прогоняет этот набор офлайн, без патчей ядра и без сети. Начните с
[рабочего примера для текстового адаптера](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/platformAdapter#проверка-и-публикация),
затем добавьте к валидному текстовому запросу фикстуры реальных возможностей платформы.

```ts
import { runAdapterConformance } from 'umbot/test';
import { MyPlatformAdapter } from './platforms/MyPlatformAdapter.js';

async function main(): Promise<void> {
    // Каркас из `npx umbot add platform MyPlatform`.
    const adapter = new MyPlatformAdapter();
    const report = await runAdapterConformance({
        adapter,
        // Каждый сценарий получает новый экземпляр: init/destroy не влияют друг на друга.
        createAdapter: () => new MyPlatformAdapter(),
        fixtures: {
            // Валидный приватный запрос в формате платформы.
            text: { body: JSON.stringify(adapter.getQueryExample('привет', '42', 0, {})) },
        },
    });

    console.log(`passed: ${report.passed.join(', ')}`);
    // Разберите skipped до публикации: там должны остаться только неприменимые случаи.
    console.log(`skipped: ${report.skipped.length}, failed: ${report.failed.length}`);
    if (report.failed.length > 0) {
        console.error(report.failed);
        process.exitCode = 1;
    }
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
```

| Фикстура                           | Что проверяется                                                                                                    |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `text`                             | Распознавание платформы и прохождение приватного текстового запроса: 200 и один запуск обработчика.                |
| `badSignature`, `missingSignature` | Отказ 401/403 до обработчика. `missingSignature` по умолчанию — та же фикстура без заголовков.                     |
| `serviceEvent`                     | Событие подтверждается, обработчик команды не выполняется.                                                         |
| `group`                            | Адаптер заполняет `chatId`: запрос из группы или треда не теряет адрес ответа.                                     |
| `batch`                            | Доставка конверта, порядок и повтор событий. Для проверок `batch-order` и `batch-retry` нужны минимум три события. |

Поля `method` и `url` фикстуры необязательны: по умолчанию запрос идёт как `POST /conformance`.
Если адаптер реализует `handleIngress()` и принимает только свой путь или метод (например,
`POST /echo-webhook`), укажите это в фикстуре: `{ method: 'POST', url: '/echo-webhook', body,
headers }`. Иначе ingress вернёт отказ, и сценарии `platform-detection`, `private-text` и
`shutdown-drain` упадут.

Если у Viber задан токен, включите в `headers` корректный `x-viber-content-signature` для каждой
валидной фикстуры. Вычисляйте HMAC-SHA256 тестовым токеном от точной строки `body` и передавайте
подпись в шестнадцатеричном виде.

Стандартные запросы VK и MAX включают поля, необходимые для проверок повторной доставки.
Для одинаковых пользователя и номера сообщения `getQueryExample()` возвращает те же
`event_id` у VK и пару `timestamp` / `mid` у MAX.

По умолчанию выполняются все применимые сценарии:

- `platform-detection`, `signature` — распознавание платформы и проверка подписи;
- `private-text`, `group-chat`, `service-events` — приватный текст, группа и служебные события;
- `duplicate-delivery`, `duplicate-in-flight`, `duplicate-takeover` — повторы доставки (нужен
  `getDeliveryId`);
- `batch`, `batch-retry`, `batch-order`, `shutdown-batch` — конверты событий (нужен
  `splitDelivery`);
- `ack-queue-modes`, `unsupported-ui`, `shutdown-drain` — режимы очереди при ack-дедлайне, отказ
  `editMessage` и завершение при `close()`.

Список можно сузить опцией `scenarios`.

`capabilities` заполняются после инициализации первого адаптера: по ним видно, какие возможности
адаптер заявил (`platformName`, `isVoice`, `limit`, подпись, `handleIngress`, `splitDelivery`,
`getDeliveryId`, `ackDeadline`, `supportedEvents`). Если сценарий неприменим, он попадает в
`skipped`, а не в `passed`: пустой `failed` означает, что адаптер соответствует проверенной части
контракта ядра.

Проверка имитирует HTTP-вход и не отправляет ответ в API платформы. Сетевые вызовы внутри
инициализации и разбора запроса подмените в тестах пакета. В CI также проверьте компиляцию с
публичными импортами из установленного umbot, а доставку на реальной платформе — отдельно.

## Проверка диагностики

Когда ответ не такой, как ожидалось, полезно увидеть, что произошло внутри запроса: какие этапы
он прошёл, какая команда выполнялась, почему ответ пустой. Для этого в тест включают диагностику
так же, как в приложении, но с предсказуемыми ID: `requestIdFactory` убирает случайность из
отчётов. Сбор по умолчанию выключен: подписка сама его не включает.

```ts
import { AlisaAdapter } from 'umbot/plugins';
import { BotTest } from 'umbot/test';

async function checkDiagnostics(): Promise<void> {
    // В тесте ID предсказуем: assertions не зависят от randomUUID.
    let request = 0;
    const bot = new BotTest()
        .use(new AlisaAdapter())
        .setLogger({ log: () => {}, warn: () => {}, error: () => {} })
        .setAppConfig({
            diagnostics: {
                enabled: true, // без этого подписки молчат
                trace: false, // трассировка не нужна: проверяем события
                requestIdFactory: () => `test-request-${++request}`,
            },
        });

    const events: string[] = [];
    bot.onDiagnostic((event) => {
        events.push(event.name);
    });

    await bot.simulate('привет', { platform: 'alisa' });
    // Асинхронные подписчики успевают доработать только к закрытию.
    await bot.close();

    expect(events).toContain('request.end');
}
```

`simulate()` помечает запрос как тестовый: пустой ответ попадёт в диагностику как `response.empty`,
хотя автоответ отключён. Перед проверкой асинхронных хуков дождитесь `close()`, иначе assert может
выполниться раньше, чем подписчик закончит работу. Рабочий тест связи `command.error` и `request.end`
приведён в [диагностике](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/diagnostics#проверка-в-bottest).

## Справочник экспортов

Модуль `umbot/test` экспортирует классы, функции и типы для всех инструментов статьи:

| Экспорт                                                                         | Что это                                                                                        |
| ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `BotTest`                                                                       | Класс для консольного диалога и симуляции запросов                                             |
| `replayConversation`                                                            | Последовательное воспроизведение native-событий через `webhookEvent`                           |
| `runAdapterConformance`                                                         | Прогон conformance-сценариев против адаптера                                                   |
| `IBotTestParams`                                                                | Параметры `test()`: что печатать в консоль                                                     |
| `ISimulateOptions`                                                              | Опции `simulate()`: платформа, пользователь, состояние, `withDetails`, перехват                |
| `IBotTestDetails`, `IBotTestOutgoingDetails`, `IBotTestOutgoingRequest`         | Детали ответа и перехваченный HTTP-запрос                                                      |
| `IReplayStep`, `IReplayOptions`, `IReplayResult`                                | Шаг, опции и результат replay                                                                  |
| `IAdapterConformanceSuite`, `IAdapterConformanceFixtures`, `IConformanceReport` | Параметры прогона и отчёт kit'а                                                                |
| `IAdapterCapabilities`, `IConformanceRequest`, `TConformanceScenario`           | Возможности адаптера, сырой запрос и имена сценариев                                           |
| `TUserBotConfigCb`                                                              | Callback конфигурации из 2.x; оставлен для обратной совместимости, фреймворком не используется |
