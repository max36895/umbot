# Архитектура расширений: плагины и адаптеры

Приложение на umbot собирается из расширений: адаптер платформы переводит запросы и ответы,
адаптер БД сохраняет состояние, функциональный плагин добавляет поведение, например NLU или
перевод ответов. Все они подключаются через `bot.use()` и получают доступ к приложению через
`AppContext` — поэтому не нужно менять ядро, чтобы добавить свою возможность.

При подключении объектного плагина umbot вызывает `init(appContext, bot)`. Через контекст плагин
получает настройки текущего приложения. Если расширение создаёт подписки или открывает
соединения, предусмотрите их очистку при [закрытии приложения](#жизненный-цикл-плагина):
`bot.close()` дожидается асинхронного завершения.

Чтобы начать с работающего примера, выберите нужный маршрут:

- [Адаптер платформы](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/platformAdapter#рабочий-адаптер-для-текстовой-команды) — текстовый запрос, обработчик и проверка вебхука.
- [Адаптер БД](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/dbAdapter#проверка-заготовки-через-бота) — заготовка, сохранение состояния и переход к драйверу.
- [Функциональный плагин](#как-написать-свой-функциональный-плагин) — подключение поведения к готовому приложению.

## Типы расширений

Расширения различаются тем, в какой реестр `AppContext` они регистрируются и кто их вызывает.

1. Функциональные плагины (i18n, NLU, кастомные RegExp). Регистрируются в `appContext.plugins`
   под системным ключом и вызываются фреймворком.
2. Кастомные плагины. Регистрируются в `appContext.plugins` под любым вашим ключом; вы
   вызываете их вручную из своего кода.
3. Адаптеры БД (Mongo, File). Регистрируются в `appContext.database.adapter`; как написать
   свой — в [контракте адаптера БД](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/dbAdapter).
4. Платформенные адаптеры (Telegram, Alisa, VK). Регистрируются в `appContext.platforms`; как
   написать свой — в [контракте адаптера платформы](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/platformAdapter).

Платформенный адаптер — самый «богатый» вид расширения: кроме разбора запроса и сборки ответа он
объявляет, какие универсальные события выставляет (`supportedEvents` → `bot.addEvent`), может
реализовать [разбор входящих вложений](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/platformAdapter#входящие-вложения)
и отдать бизнес-логике API-фасад своей платформы (`createApi` → `controller.api`). Для
мессенджеров, которые забирают обновления сами (Telegram, VK, MAX), есть ещё точка long
polling (`getUpdates` → `bot.startPolling()`); для остальных (Алиса, Маруся, SmartApp, Viber —
только вебхук) polling не нужен вовсе: метод необязателен и без реализации фреймворк его не
вызывает. Для всех мессенджеров — ID доставки для дедупликации повторов вебхука (`getDeliveryId`)
и признак подписи вебхука (`isSignatureSupported`), для голосовых платформ — срок ответа
(`getResponseTimeout`). Все они опциональны и описаны в контракте адаптера платформы.

Что уже входит в `umbot`, какие официальные и сторонние пакеты существуют и как добавить свой —
в [реестре экосистемы](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/ecosystem). Кратко:
встроенные адаптеры и функциональные плагины лежат в `umbot/plugins`, готовые middleware — в
`umbot/middleware`; сторонние пакеты именуются `umbot-<domain>-<name>` и объявляют проверенный
диапазон `"umbot": "^3.x"` в `peerDependencies`.

## Как написать свой функциональный плагин

Наследоваться от базовых классов не нужно. Достаточно реализовать функцию или объект и
поместить его в нужный слот `appContext.plugins`. Рассмотрим это на плагине перевода: команда
пишет ключ в `controller.text`, а плагин подменяет ключ переводом перед отправкой.

```ts
import { AppContext, Bot, createPlugin } from 'umbot';

const myI18nPlugin = createPlugin((appContext: AppContext, _bot: Bot) => {
    const translations: Record<string, string> = {
        hello: 'Привет',
        bye: 'Пока',
    };

    // Системный слот i18n: фреймворк вызывает его с текущим текстом.
    appContext.plugins['i18n'] = (key: string) => translations[key] ?? key;

    // Возвращённая функция выполнится при закрытии приложения.
    return () => {
        appContext.log('i18n plugin destroyed');
    };
});

const bot = new Bot();
bot.use(myI18nPlugin);

bot.addCommand('hello', ['привет'], (_, controller) => {
    // В ответ попадёт «Привет»: i18n-плагин переведёт ключ.
    controller.text = 'hello';
});
```

`createPlugin()` выставляет маркер `isPlugin = true`. Без него `bot.use()` воспримет функцию как
middleware — глобальный перехватчик запросов, — а не как плагин, и регистрация внутри неё не
выполнится. Код при этом выглядит правильно и ошибки не выдаёт, поэтому не выставляйте флаг
вручную: используйте `createPlugin()`.

Функция очистки может быть асинхронной: `bot.close()` дожидается возвращённого промиса так же,
как асинхронного `destroy()` классового плагина. Если ресурсов нет, функцию можно не
возвращать.

## Классовый плагин

Класс нужен, когда плагину мало одного слота: у него появляется состояние и несколько методов,
а очистка требует доступа к тому же состоянию. `init()` сохраняет контекст, `destroy()`
освобождает ресурсы.

```ts
import { AppContext, Bot, IPlugin } from 'umbot';

class MyI18nPlugin implements IPlugin {
    // Контекст нужен и в destroy, поэтому сохраняем его при инициализации.
    #appContext?: AppContext;

    init(appContext: AppContext, _bot: Bot): void {
        this.#appContext = appContext;
        appContext.plugins['i18n'] = (key: string) => `Перевод для: ${key}`;
    }

    destroy(_bot: Bot): void {
        // Закрываем соединения и снимаем подписки, созданные в init().
        this.#appContext?.log('i18n plugin destroyed');
    }
}

const bot = new Bot();
bot.use(new MyI18nPlugin());
```

## Системные слоты

Системные слоты вызываются фреймворком, поэтому их сигнатуры нужно соблюдать.

| Плагин | Сигнатура                                                                                                                      | Описание                                    |
| ------ | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------- |
| i18n   | (key: string, ...params: unknown[]) => string                                                                                  | Локализация текста                          |
| nlu    | (text: string, platformNlu: INlu, platform: string, request: unknown, context: INluProviderContext) => INlu \| Promise\<INlu\> | Обработка естественного языка               |
| regExp | () => RegExpConstructor                                                                                                        | Кастомная реализация RegExp (например, re2) |

Каждый слот принимает две равноправные формы: саму функцию либо объект с методом `getData` той
же сигнатуры. Фреймворк проверяет тип и вызывает либо `plugins.i18n(...)`, либо
`plugins.i18n.getData(...)`. Объектную форму выбирайте, когда плагину нужно несколько методов
или явный жизненный цикл; замыкание тоже хранит состояние, но объект удобнее для инспекции
и замены.

### Пример i18n-плагина

Для i18n фреймворк вызывает слот с одним аргументом — текущим `controller.text` в роли `key`.
Дополнительные параметры сигнатуры зарезервированы на будущее, поэтому полагаться на них не
стоит.

```ts
import { createPlugin } from 'umbot';

const i18nPlugin = createPlugin((appContext) => {
    const translations: Record<string, string> = {
        hello: 'Привет',
        bye: 'Пока',
    };

    appContext.plugins['i18n'] = (key: string) => translations[key] || key;
});
```

### Пример NLU-плагина

NLU-плагин, в отличие от i18n, получает все пять аргументов сигнатуры. `context.signal`
отменяется по таймауту `nluTimeoutMs` — передайте его в `fetch`, иначе внешний сервис удержит
обработку дольше лимита.

```ts
import type { INlu, INluProviderContext } from 'umbot';
import { createPlugin } from 'umbot';

const nluPlugin = createPlugin((appContext) => {
    appContext.plugins['nlu'] = (
        _text: string,
        platformNlu: INlu,
        _platform: string,
        _request: unknown,
        _context: INluProviderContext,
    ) => {
        // Обогащаем NLU интентом из внешнего сервиса, сохраняя данные платформы.
        return {
            ...platformNlu,
            intents: {
                ...platformNlu.intents,
                custom_intent: { slots: [] },
            },
        };
    };
});
```

## Свой плагин под своим ключом

Плагин можно использовать для любых задач — кэширования, работы с внешним API, бизнес-правил —
и зарегистрировать под собственным ключом. В отличие от системных слотов, такой плагин никто не
вызывает автоматически: обращайтесь к нему из команд и контроллера.

```ts
import type { BotController } from 'umbot';
import { AppContext, Bot, createPlugin } from 'umbot';

const myCustomCachePlugin = createPlugin((appContext: AppContext) => {
    const cache = new Map<string, unknown>();

    // Значение слота — функция или объект с методом getData.
    appContext.plugins['myCustomCache'] = {
        getData(operation: unknown, key: unknown, value?: unknown): unknown {
            if (operation === 'set') {
                cache.set(String(key), value);
                return true;
            }
            if (operation === 'get') {
                return cache.get(String(key));
            }
            return undefined;
        },
    };
});

const bot = new Bot();
bot.use(myCustomCachePlugin);

bot.addCommand('save_data', ['сохрани'], (text, controller: BotController) => {
    // Реестр типизирован общим AnyPluginData, поэтому сужаем тип до своей реализации.
    const cache = controller.appContext.plugins['myCustomCache'] as
        { getData: (...args: unknown[]) => unknown } | undefined;
    if (cache) {
        cache.getData('set', 'last_command', text);
        controller.text = 'Данные сохранены в кастомный кэш!';
    }
});
```

## Жизненный цикл плагина

1. **Инициализация.** При вызове `bot.use(plugin)` umbot вызывает `plugin.init(appContext, bot)`.
2. **Работа.** Плагин регистрирует обработчики в `appContext.plugins`, которыми пользуется
   фреймворк или ваш код.
3. **Уничтожение.** При вызове `bot.clearUse()` или завершении приложения вызывается
   `plugin.destroy(bot)`. `bot.close()` дожидается асинхронного `destroy()`, поэтому плагин
   успевает закрыть соединения до завершения процесса. Ошибка `destroy()` логируется и не
   отменяет очистку остальных плагинов.

`destroy()` нужен для освобождения ресурсов: закрытия соединений, отписки от событий, очистки
таймеров. В интерфейсе `IPlugin` метод обязателен: класс с `implements IPlugin` должен его
реализовать, даже если очищать нечего (пустая реализация). Функциональный плагин без
`destroy` работает: runtime вызывает метод опционально.

## Транспортный контракт

Платформенный адаптер может принимать нестандартный HTTP-вход через `handleIngress`, разрешать
ранний `ackEarly` и разделять batch через `splitDelivery`. Всё это опционально: существующий
JSON-контракт сохранён. Подробности — в
[описании HTTP ingress, ack и batch](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/platformAdapter#http-ingress).
Внешние адаптеры проверяются
[conformance kit](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/testing#conformance-kit-внешнего-адаптера-32).
