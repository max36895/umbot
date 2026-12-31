# Рецепты umbot: готовые решения типовых задач

Рецепт — это рабочий фрагмент для приложения, которое уже собрано: `Bot` создан, адаптер
платформы подключён, точка входа вызывает `bot.start()`. Саму настройку рецепты не повторяют:
её показывает [первый рабочий пример](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/GUIDE#первый-ответ).
Подключение адаптеров платформ и базы данных разобрано в том же
[GUIDE](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/GUIDE).

Если фрагмент принимает `bot`, вставьте его в свой модуль настройки и вызовите функцию до
`bot.start()`. Проверить поведение без платформы можно через `BotTest.simulate()`: он проходит
тот же путь запроса, что и настоящий вебхук, и показывает готовый ответ.

Рецепты идут примерно в том порядке, в котором задачи появляются в приложении: сначала ответ на
реплику, затем диалог и состояние, затем внешние сервисы, хранение и эксплуатация. Каждый рецепт
самостоятелен, но ссылки на соседние подсказывают, что менять, если ваш случай сложнее.

- **Ответ и диалог** — [echo](#рецепт-1-простой-echo-навык),
  [регистрация по шагам](#рецепт-2-многошаговая-регистрация),
  [игра со счётом](#рецепт-3-игра-с-прогрессом),
  [карточка товара](#рецепт-4-карточка-товара-с-кнопкой), [звуки](#рецепт-5-звуки-победы),
  [пагинация](#рецепт-6-пагинация), [меню из экранов](#рецепт-20-меню-из-экранов).
- **Ответ и внешний сервис** — [HTTP-запрос с тайм-аутом](#рецепт-7-http-запрос-к-внешнему-api),
  [авторизация Алисы](#рецепт-8-авторизация-алисы-полный-flow),
  [кнопка с payload](#рецепт-9-кнопка-с-payload--кроссплатформенный-паттерн),
  [потоковый ответ модели](#рецепт-21-потоковый-ответ-llm-с-печатает-и-отменой).
- **Возможности приложения** — [rate limiter](#рецепт-10-средство-безопасности--rate-limiter),
  [Express](#рецепт-11-express--umbot), [Preload](#рецепт-12-preload-медиа-при-старте),
  [свой логгер](#рецепт-13-кастомный-логгер-winstonpino),
  [middleware](#рецепт-14-несколько-middleware-с-общей-логикой),
  [свой NLU](#рецепт-15-свой-nlu-плагин), [i18n-плагин](#рецепт-16-i18n-плагин),
  [Telegram inline](#рецепт-17-telegram-inline-mode).
- **Локализация, память и UI без фабрик** — [локализация `createI18n`](#рецепт-23-локализация-на-несколько-языков-плагин-createi18n),
  [история + LLM](#рецепт-24-поддержка-с-историей-и-llm-агентом), [меню и форма без фабрик](#рецепт-26-меню-и-форма-без-фабрик),
  [чат-тема Telegram](#рецепт-27-подписка-на-чат-тему-telegram-форум), [TTL-заявка](#рецепт-28-заявка-с-ttl-и-конкурентным-подтверждением),
  [сценарии из нескольких компонентов](#сценарии-из-нескольких-компонентов).
- **Хранение и фоновые задачи** — [свои таблицы](#рецепт-18-свои-таблицы-приложения),
  [рассылка по расписанию](#рецепт-19-рассылка-по-расписанию),
  [обновление схемы](#рецепт-25-обновление-схемы-базы-данных),
  [retention и удаление данных](#рецепт-30-retention-и-удаление-данных).
- **Эксплуатация и расширения** — [метрики Prometheus](#рецепт-22-экспорт-метрик-в-prometheus),
  [внешний протокол доставки](#рецепт-29-внешний-content-протокол-discordslack-like).

## Команды и ответы

Запрос проходит через событийные обработчики, шаги и команды — именно в этом порядке. Начнём с
самого конца этой цепочки: как ответить, когда ни одна команда не подошла, а затем добавим
диалог, состояние и визуальный ответ.

### Рецепт 1: Простой echo-навык

`FALLBACK_COMMAND` — обработчик последнего шанса. Он срабатывает, только если запрос не забрали
события, шаги, команды и интенты. Это полезно на старте, когда команд ещё мало, и как страховка в
диалоге: пользователь не должен упираться в заглушку «Извините, но я вас не понимаю».

```ts
import { FALLBACK_COMMAND, type Bot } from 'umbot';

export function addEcho(bot: Bot): void {
    // Пустой список слотов: у fallback-команды нет своих триггеров, её вызывает ядро.
    bot.addCommand(FALLBACK_COMMAND, [], (_, ctx) => {
        // originalUserCommand хранит исходный регистр, userCommand уже приведён к нижнему.
        const input = ctx.originalUserCommand?.trim();
        ctx.text = input ? `Вы сказали: ${input}` : 'Скажите что-нибудь, и я повторю.';
    });
}
```

После вызова `addEcho(bot)` отправьте «Как дела?». Бот ответит «Вы сказали: Как дела?».
Если реплика подходит зарегистрированной команде, сработает её обработчик: fallback выполняется
последним. Поэтому в нём не стоит держать бизнес-логику — только общий ответ и подсказку.

Эхо отвечает одной репликой. Следующая задача — диалог, в котором бот задаёт вопрос и ждёт ответ.

### Рецепт 2: Многошаговая регистрация

Шаг — это обработчик следующего сообщения. Команда устанавливает `ctx.thisIntentName`, ядро
сохраняет имя шага в `userData.oldIntentName` (а если платформа прислала `state`, а `userData`
пуст — в `state.oldIntentName`), и следующий запрос попадает уже в `addStep`. Так собирается
анкета: вопрос, ответ, следующий вопрос. Без шагов пришлось бы держать состояние вручную
и проверять его в каждой команде.

```ts
import type { Bot, BotController, IUserData } from 'umbot';

interface RegData extends IUserData {
    name?: string;
    age?: number;
}

export function registerSignup(bot: Bot): void {
    bot.addCommand('register', ['регистрация'], (_, ctx) => {
        ctx.text = 'Введите имя:';
        // Следующий запрос пользователя обработает шаг reg_name.
        ctx.thisIntentName = 'reg_name';
    });

    bot.addStep('reg_name', (ctx: BotController<RegData>) => {
        // originalUserCommand не приведён к нижнему регистру — имя сохранится как ввёл пользователь.
        const name = ctx.originalUserCommand?.trim();
        if (!name) {
            // Шаг не меняется: повторный запрос снова попадёт в reg_name.
            ctx.text = 'Укажите имя, чтобы продолжить.';
            return;
        }

        ctx.userData.name = name;
        ctx.text = `Привет, ${name}! Сколько вам лет?`;
        ctx.thisIntentName = 'reg_age';
    });

    bot.addStep('reg_age', (ctx: BotController<RegData>) => {
        const value = ctx.userCommand?.trim() ?? '';
        const age = Number(value);
        if (!/^\d+$/.test(value) || age < 1 || age > 120) {
            ctx.text = 'Введите возраст целым числом от 1 до 120.';
            // Неверный ответ оставляет пользователя на том же шаге.
            return;
        }

        ctx.userData.age = age;
        ctx.text = `Готово! Вам ${age} лет.`;
        // null завершает последовательность: следующее сообщение снова ищет команду.
        ctx.thisIntentName = null;
    });
}
```

Вызовите `registerSignup(bot)` и по очереди отправьте «регистрация», «Иван», «18 лет» и «18»
от одного пользователя. Бот сначала спросит имя и возраст, затем повторит вопрос о возрасте
и завершит регистрацию после числа.

Состояние шага живёт в `userData.oldIntentName` (или `state.oldIntentName`, если `userData` пуст),
поэтому для продолжения диалога после рестарта нужно хранилище: адаптер БД или
`isLocalStorage: true` (подробнее — в
[GUIDE, «Состояние разговора»](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/GUIDE#состояние-разговора)).
Если полей много и они однотипные, вместо цепочки шагов используйте
[формы](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/api-reference#формы-addform): они дают
проверки и лимит попыток; отмена распознаётся как команда/текст, а кнопку отмены добавьте сами,
если она нужна.

Регистрация линейная. Следующий пример показывает сценарий, где нужно помнить число между
запросами.

### Рецепт 3: Игра с прогрессом

Счёт и уровень — данные, которые живут дольше одного запроса. `userData` загружается в начале
обработки и сохраняется в конце, поэтому счёт не сбрасывается на каждом сообщении. Если хранилище
не подключено, после рестарта игра начнётся с нуля — это первое, что стоит проверить, когда
«прогресс пропал».

```ts
import type { Bot, BotController, IUserData } from 'umbot';

interface GameData extends IUserData {
    score?: number;
    level?: number;
}

export function registerGame(bot: Bot): void {
    bot.addCommand('play', ['играть', 'ещё раз'], (_, ctx: BotController<GameData>) => {
        // ?? 0 — первый запрос: поля ещё нет в userData.
        const score = (ctx.userData.score ?? 0) + 10;
        const level = Math.floor(score / 100) + 1;
        ctx.userData.score = score;
        ctx.userData.level = level;

        ctx.text = `Счёт: ${score}, уровень: ${level}`;
        // Текст кнопки совпадает со слотом «ещё раз» — нажатие снова вызовет эту команду.
        ctx.buttons.addBtn('Ещё раз');
    });
}
```

Отправьте «играть», затем нажмите «Ещё раз». Счёт вырастет с 10 до 20. Хранилище —
то же, что в рецепте регистрации: подключённый адаптер БД или `isLocalStorage` для локального
теста.

Текст и число — не единственный ответ. На платформах с экраном можно показать карточку.

### Рецепт 4: Карточка товара с кнопкой

Карточка объединяет изображение, название, описание и кнопку. Навык на Алисе или Марусе
показывает её на устройстве с экраном, а в чат-боте — как сообщение с картинкой. `ctx.isScreen`
заполняют только голосовые адаптеры, поэтому проверять его у чат-платформ не нужно: иначе
Telegram и VK получили бы «нужен экран» вместо карточки.

```ts
import type { Bot } from 'umbot';

export function registerProduct(bot: Bot): void {
    bot.addCommand('show_product', ['покажи товар'], (_, ctx) => {
        // В чате isScreen не заполняется, но карточка всё равно поддерживается.
        const platform = ctx.appContext.platforms[String(ctx.appType)];
        if (platform?.isVoice && !ctx.isScreen) {
            ctx.text = 'Этот раздел требует экран. Откройте навык на устройстве с экраном.';
            return;
        }
        // text озвучивается, tts — то, что произнесёт голосовой помощник.
        ctx.text = '';
        ctx.tts = 'Посмотрите этот товар';
        ctx.card
            .addOneImage('https://shop.example.com/img/1.jpg', 'iPhone 15', '99 990 ₽')
            // payload вернётся с нажатием кнопки — по нему приложение поймёт, что купить.
            .addButton({ title: 'Купить', payload: { action: 'buy', id: 1 } });
    });
}
```

Если платформа не поддерживает карточки, адаптер отправит текст и кнопки. Сами типы карточек
отличаются: у Алисы это `BigImage` и `ItemsList`, у Telegram — фото или медиагруппа. Сводная
таблица — в [интеграции с платформами](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/platform-integration#возможности-платформ).

Карточка — визуальный ответ. У голосовых платформ есть ещё один канал воздействия — звук.

### Рецепт 5: Звуки победы

Звук делает голосовой ответ живым, но только там, где платформа умеет его проигрывать. Строка
звука живёт в `tts`, а не в `text`: содержимое `tts` синтезируется или проигрывается, а `text`
читается как обычный текст. Если положить звук в `text`, пользователь услышит название эффекта.

```ts
import { SoundConstants, type Bot } from 'umbot';

export function registerWin(bot: Bot): void {
    bot.addCommand('win', ['победа', 'выиграл'], (_, ctx) => {
        // text остаётся для чат-платформ, tts — для Алисы и Маруси.
        ctx.text = 'Вы выиграли!';
        ctx.tts =
            `${SoundConstants.S_EFFECT_HAMSTER}Ура!${SoundConstants.S_EFFECT_END} ` +
            `Поздравляю! ${SoundConstants.S_AUDIO_GAME_WIN} Вы великолепны!`;
    });
}
```

Стандартные эффекты и аудио доступны как константы `SoundConstants`; свои файлы можно
предзагрузить через [Preload](#рецепт-12-preload-медиа-при-старте). На чат-платформах `tts`
не отправляется, поэтому текст должен быть понятен сам по себе.

Ответ на один запрос готов. Если элементов много, понадобится постраничный вывод.

### Рецепт 6: Пагинация

`Navigation` режет список на страницы и распознаёт команды «дальше» и «назад» в реплике. Объект
`nav` живёт в памяти процесса, поэтому текущую страницу нужно хранить в `userData`: иначе после
рестарта или при параллельных запросах пользователь вернётся на первую страницу.

```ts
import { BotController, Navigation, type Bot, type IUserData } from 'umbot';

interface ListData extends IUserData {
    page?: number;
}

const items = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'];
// 3 элемента на странице: остальное скрыто за «дальше».
const nav = new Navigation<string>(3);

export function registerList(bot: Bot): void {
    bot.addCommand(
        'list',
        ['список', 'дальше', 'назад'],
        (userCommand, ctx: BotController<ListData>) => {
            // Страница из пользовательских данных, а не из состояния объекта nav.
            ctx.userData.page ??= 0;
            nav.thisPage = ctx.userData.page;

            const page = nav.getPageElements(items, userCommand || '');
            // getPageElements меняет thisPage — сохраняем результат обратно.
            ctx.userData.page = nav.thisPage;

            ctx.text = page.map((s, i) => `${i + 1}. ${s}`).join('\n');
            for (const caption of nav.getPageNav()) {
                ctx.buttons.addBtn(caption);
            }
            const info = nav.getPageInfo();
            if (info) ctx.buttons.addBtn(info);
        },
    );

    // Выбор по имени — отдельная команда: она не должна перехватывать «дальше» и «назад».
    bot.addCommand('select_item', items, (userCommand, ctx: BotController<ListData>) => {
        nav.thisPage = ctx.userData.page ?? 0;
        // Ищем только на текущей странице: элемент с другой страницы не выбран.
        const selected = nav.selectedElement(items, userCommand || '', []);
        ctx.text = selected
            ? `Вы выбрали: ${selected}`
            : 'Не нашёл такого элемента на текущей странице.';
    });
}
```

Отправьте «список», затем «дальше» и «назад». Нажатия кнопок с текстом «дальше» тоже попадут
в команду `list`, потому что её слоты совпадают с подписями.

Список получен из памяти. Дальше — данные из внешнего сервиса.

### Рецепт 7: HTTP-запрос к внешнему API

Внешний API — типичный источник данных и типичная причина, почему ответ не укладывается в лимит
платформы: без тайм-аута запрос может ждать минутами. В обработчике используйте `fetch` с
`AbortController` либо встроенный `Request`: у него тайм-аут уже стоит, а в тестах запрос
подменяется через `appContext.httpClient`.

```ts
import type { Bot } from 'umbot';

export function registerWeather(bot: Bot): void {
    bot.addCommand('weather', ['погода'], async (_, ctx) => {
        const abortController = new AbortController();
        // 3 секунды — с запасом к порогу ошибки umbot 3,9 с; для чат-ботов можно больше.
        const timeout = setTimeout(() => abortController.abort(), 3000);
        try {
            const url = 'https://api.weather.example.com/current?city=moscow';
            const res = await fetch(url, { signal: abortController.signal });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const data = (await res.json()) as { temp: number; condition: string };
            ctx.text = `Сейчас ${data.temp}°C, ${data.condition}`;
        } catch {
            // Пользователю нужен понятный ответ, причина уже в логе/исключении.
            ctx.text = 'Не удалось узнать погоду. Попробуйте позже.';
        } finally {
            // Таймер обязательно очищаем: иначе он держит event loop.
            clearTimeout(timeout);
        }
    });
}
```

Встроенный `Request` избавляет от ручного тайм-аута и возвращает `status`/`data` вместо
исключений:

```ts
import { Request, type Bot } from 'umbot';

export function registerWeatherRequest(bot: Bot): void {
    bot.addCommand('weather', ['погода'], async (_, ctx) => {
        const request = new Request(ctx.appContext);
        request.get = { city: 'moscow' };
        const res = await request.send<{ temp: number; condition: string }>(
            'https://api.weather.example.com/current',
        );
        // status=false — сеть, тайм-аут или HTTP-отказ; причина уже в логе.
        ctx.text =
            res.status && res.data
                ? `Сейчас ${res.data.temp}°C, ${res.data.condition}`
                : 'Не удалось узнать погоду. Попробуйте позже.';
    });
}
```

Поля `Request` (тело, заголовки, метод, загрузка файла) — в
[справочнике API](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/api-reference#request).
Подмена клиента в тестах описана в
[кастомизации HTTP-слоя](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/http-client#пример-мок-в-тестах).

Обычный HTTP-запрос не требует состояния. Авторизация — отдельный сценарий, где платформа
присылает событие.

### Рецепт 8: Авторизация Алисы (полный flow)

Авторизация — не команда, а последовательность событий. Фреймворк сам выставляет
`ctx.userEvents.auth.status` и `ctx.userToken`, поэтому обработку удобнее держать в `action()`
контроллера. Команда остаётся только триггером «пользователь хочет войти».

```ts
import { BotController, type Bot } from 'umbot';

export function registerAuth(bot: Bot): void {
    // Триггер: пользователь инициировал авторизацию.
    bot.addCommand('auth', ['авторизоваться', 'войти'], (_, ctx) => {
        ctx.isAuth = true; // ядро отправит платформе start_account_linking
        ctx.text = 'Перенаправляю на авторизацию...';
    });

    // События авторизации приходят отдельными запросами — их ловит контроллер.
    bot.initBotController(
        class extends BotController {
            action(intentName: string | null, isCommand?: boolean, isStep?: boolean): void {
                // Команда и шаг уже всё сделали — не дублируем обработку.
                if (isCommand || isStep) return;

                // В запросе account_linking_complete_event статус уже true,
                // но userToken в этом же запросе ещё не передан.
                if (this.userEvents?.auth?.status === true) {
                    this.userData.authCompleted = true;
                    this.text = 'Авторизация завершена! Теперь доступны все функции.';
                    return;
                }

                // В следующих запросах Алиса присылает токен — работаем с ним.
                if (this.userToken) {
                    this.text = 'Вы уже авторизованы.';
                    // const res = await fetch('https://api.example.com/me', {
                    //     headers: { Authorization: `Bearer ${this.userToken}` },
                    // });
                }
            }
        },
    );
}
```

> `userToken` не приходит в том же запросе, что `account_linking_complete_event`: между событиями
> может быть следующий запрос Алисы. Не рассчитывайте получить токен сразу.

Backend-часть между редиректом Яндекса и возвратом `access_token` в фреймворке не реализована —
её пишет приложение.

Авторизация привязана к платформе. Кнопка с payload — кроссплатформенный способ передать
действию данные.

<a id="рецепт-9-кнопка-с-payload--кроссплатформенный-паттерн"></a>

### Рецепт 9: Кнопка с payload — кроссплатформенный паттерн

Payload — данные, которые платформа возвращает вместе с нажатием. Так кнопка «Купить» передаёт
`id` товара, и обработчику не нужно разбирать текст кнопки. Обрабатывать нажатие удобнее в
`action()` контроллера: проверка payload идёт до `intentName`, иначе текст кнопки совпадёт со
слотом команды и вызовет не тот обработчик.

```ts
import { BotController, type Bot } from 'umbot';

export function registerShop(bot: Bot): void {
    bot.addCommand('show_product', ['покажи товар'], (_, ctx) => {
        ctx.card
            .addOneImage('https://shop.example.com/1.jpg', 'Товар 1', '99 ₽')
            // id уйдёт в payload вместе с названием действия.
            .addButton({ title: 'Купить', payload: { action: 'buy', id: 1 } });
    });

    bot.initBotController(
        class extends BotController {
            action(intentName: string | null, isCommand?: boolean, isStep?: boolean): void {
                const data = this.payload as Record<string, unknown> | null;
                // Payload проверяем раньше intentName и раньше выхода по isCommand:
                // иначе кнопка «Купить» сработает как команда «купить».
                if (data?.action === 'buy') {
                    this.text = `Покупка товара #${String(data.id)} инициирована.`;
                    this.buttons.addBtn('Помощь');
                    return;
                }

                // Команда или шаг уже сформировали ответ — выходим.
                if (isCommand || isStep) return;

                // Обычная обработка по intentName: welcome, help и другие.
                this.buttons.addBtn('Помощь');
            }
        },
    );
}
```

> Если кнопка называется «Играть», её нажатие установит `userCommand = 'играть'` и может
> совпасть со слотом команды. Поэтому payload проверяется до `isCommand`.

Для типового случая есть фабрики: `bot.addAction('buy', cb)` регистрирует действие, а
`bot.defineAction<{ id: number }>('buy')` разбирает payload и собирает кнопку. Payload `'buy'`,
`{"action":"buy"}` или `{"command":"buy"}` адаптер превращает в имя действия — см.
[справочник API](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/api-reference#действия-кнопок-addaction).

## Возможности приложения

Команды отвечают на реплики, но приложению нужны и общие механизмы: ограничение частоты,
собственный HTTP-сервер, предзагрузка медиа, логи, middleware, NLU, локализация, inline-режим,
свои таблицы и фоновые задачи. Этот раздел подключает их по одному — от защиты входа до меню,
которое собирает несколько экранов.

<a id="рецепт-10-средство-безопасности--rate-limiter"></a>

### Рецепт 10: Средство безопасности — rate limiter

Платформа ограничивает частоту вызовов API, а каждое входящее сообщение обычно требует
исходящего ответа. Если пользователи пишут одновременно, приложение может превысить лимит:
ответы начнут отклоняться по 429 или задерживаться. `rateLimiter` придерживает обработку, чтобы
ответы укладывались в разрешённую частоту.

```ts
import { Bot } from 'umbot';
import { fullPlatforms } from 'umbot/plugins';
import { rateLimiter } from 'umbot/middleware';

new Bot()
    .use(fullPlatforms)
    // Лимит берётся из адаптера платформы; очередь — до 100 запросов на пользователя.
    .use(rateLimiter())
    .start('0.0.0.0', 3000);
```

Параметры `rateLimiter(maxQueueSize, inactivityTimeout, getKey)` меняют длину очереди и время
жизни записи. Подключайте один лимитер: два сложат задержки, и ответ может не уложиться в дедлайн
платформы.

```ts
// Очередь до 50 запросов, запись живёт 120 секунд.
bot.use(rateLimiter(50, 120_000));
```

Третий аргумент `getKey` задаёт свой ключ, например общий лимит на платформу вместо лимита на
пользователя. При переполнении очереди запрос отклоняется с `RateLimitQueueOverflowError`, в
`ctx.platformOptions.rateLimitOverflow` появляется флаг — по нему обработчик или `responseCb`
отличает отказ по перегрузке от ошибки бизнес-логики. Это ограничение **входящих** запросов;
исходящие вызовы API сдерживает адаптер через `sendLimit`.

Когда приложению нужен свой HTTP-сервер, лимитер и команды подключаются к нему без отдельного
процесса.

<a id="рецепт-11-express--umbot"></a>

### Рецепт 11: Express + umbot

Если у приложения уже есть Express, второй сервер не нужен: `webhookHandle` — обычный обработчик
`(req, res)`. Важно не ставить `express.json()` на маршрут вебхука: ядро читает сырое тело,
чтобы проверить подпись платформы. Если body-parser уже прочитал поток, проверка не сможет
посчитать HMAC, и платформа получит 500 вместо ответа.

```ts
import express from 'express';
import { Bot, BotController } from 'umbot';
import { fullPlatforms } from 'umbot/plugins';

class MyController extends BotController {
    action(): void {
        this.text = 'Привет из Express!';
    }
}

const bot = new Bot();
bot.use(fullPlatforms);
// Для локального примера: состояние живёт в памяти. В продакшене подключите БД.
bot.setAppConfig({ isLocalStorage: true });
bot.initBotController(MyController);

const app = express();
// Никакого express.json() здесь: webhookHandle читает исходный поток сам.
app.post('/webhook', (req, res) => bot.webhookHandle(req, res));
app.get('/health', (req, res) => res.json({ status: 'ok', ts: Date.now() }));

const server = app.listen(3000, () => console.log('Server started on :3000'));

async function shutdown(): Promise<void> {
    // Сначала перестаём принимать новые соединения, затем ждём принятые turn'ы.
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await bot.close();
}
process.once('SIGTERM', () => void shutdown());
process.once('SIGINT', () => void shutdown());
```

Порядок важен: `server.close()` прекращает новые соединения, `bot.close()` дожидается уже
принятых запросов и вызывает `destroy()` плагинов. Во время `close()` `webhookHandle` отвечает
503, чтобы платформа повторила доставку позже. Для keep-alive соединений после `bot.close()`
можно вызвать `server.closeAllConnections()` (Node 18.2+). `bot.close()` не закрывает чужой
`http.Server` — это делает приложение.

Медиа в ответе можно не загружать на первой реплике, а подготовить заранее.

### Рецепт 12: Preload медиа при старте

Голосовые платформы принимают изображения и звуки по идентификатору, который выдаёт их API.
Загрузка при первом ответе может не уложиться в лимит. `Preload` загружает файлы при старте и
сохраняет токены в БД, поэтому первый пользователь получает ответ без задержки на загрузку.

```ts
import { Bot } from 'umbot';
import { FileAdapter, fullPlatforms, T_ALISA } from 'umbot/plugins';
import { Preload } from 'umbot/preload';

async function main(): Promise<void> {
    const bot = new Bot();
    bot.use(fullPlatforms);
    // Токены хранятся в БД: без адаптера Preload загрузит файлы, но токен не сохранится.
    bot.use(new FileAdapter());

    const preload = new Preload(bot.getAppContext());
    // Методы запускают загрузку сразу и возвращают промисы — дожидаемся до старта.
    await Promise.all([
        ...preload.loadImages(['./media/img1.jpg', './media/img2.png'], [T_ALISA], {
            alisaSkillId: 'ваш-skill-id',
        }),
        ...preload.loadSounds(['./media/win.mp3', './media/lose.mp3'], [T_ALISA], {
            alisaSkillId: 'ваш-skill-id',
        }),
    ]);

    bot.start('0.0.0.0', 3000);
}

main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
});
```

Токены кэшируются в таблицах `ImageTokens` и `SoundTokens`, поэтому при повторном запуске и при
отправке файла загрузка не нужна. В примере `FileAdapter` — для локального запуска; в продакшене
возьмите `MongoAdapter`. Без DB-адаптера кэша нет: `Preload` прогреет загрузку, но токен не
сохранится, и адаптер загрузит файл заново. Если загрузка не удалась, приложение продолжит работу
и повторит попытку при первой отправке — ошибка уже будет в логе.

Логи приложения тоже можно направить в свою систему.

### Рецепт 13: Кастомный логгер (Winston/Pino)

Свой логгер нужен, когда записи должны уходить в Winston, Pino, облачный сборщик или систему
алертов. `setLogger` принимает объект с методами `log`, `error`, `warn` и `metric`; встроенная
запись в `logs/` при этом заменяется.

```ts
import winston from 'winston';
import { Bot } from 'umbot';

const logger = winston.createLogger({
    level: 'info',
    format: winston.format.json(),
    transports: [new winston.transports.Console()],
});

const bot = new Bot();
bot.setLogger({
    log: (...args) => logger.info(args.join(' ')),
    error: (msg, meta) => logger.error(msg, meta),
    warn: (msg, meta) => logger.warn(msg, meta),
    // metric вызывается только если метод задан: без него метрики не собираются.
    metric: (name, value, labels) => logger.info({ metric: name, value, labels }),
    // Маскировка секретов включена по умолчанию; false оставляйте только для отладки.
    maskSecrets: true,
});
```

`maskSecrets` скрывает токены и пароли в `error`/`warn`/`metric`, но **не** в `log`: в `log`
передавайте только безопасные значения. Если свой логгер не установлен, ошибки пишутся в
`error_log` (по умолчанию `<cwd>/logs`) и дублируются в stderr вне режима `dev`.

Когда логирование нужно не в одном месте, а для всех запросов, его оформляют как middleware.

### Рецепт 14: Несколько middleware с общей логикой

Middleware выполняет общую логику до команды: логирование, проверку, ограничение. Глобальный
выполняется для всех платформ, платформенный — только для указанной. Одна фабрика с меткой
позволяет не копировать код для каждого канала.

```ts
import { BotController, type MiddlewareNext } from 'umbot';
import { T_ALISA, T_TELEGRAM } from 'umbot/plugins';

// Фабрика: одна логика, разные метки.
const logMiddleware =
    (label: string) =>
    async (ctx: BotController, next: MiddlewareNext): Promise<void> => {
        ctx.appContext.log(`[${label}] → ${ctx.userCommand}`);
        await next();
        // Ответ ещё не сформирован: команда выполнится после всей цепочки middleware.
        ctx.appContext.log(`[${label}] ←`);
    };

bot.use(logMiddleware('global'));
// Платформенный middleware выполняется после глобальной цепочки.
bot.use(T_ALISA, logMiddleware('alisa'));
bot.use(T_TELEGRAM, logMiddleware('telegram'));
```

Для запроса Алисы порядок будет `[global] →` → `[global] ←` → `[alisa] →` → `[alisa] ←`;
для Telegram — с меткой `telegram`. Middleware другой платформы в этом запросе не выполняется.
Текст ответа логируйте в `onTurn.afterResponse` (`ctx.content`) или в `responseCb` у
`bot.start()` — только там он уже готов. Если middleware
не вызывает `next()`, обработка запроса останавливается: это способ сделать проверку, но не
способ «продолжить потом».

Проверки перед командами удобнее выносить в `bot.beforeCommand()`: он получает имя выбранной
команды до callback и работает в том числе с `action()`. Готовые проверки прав —
`permissionGuard` и `commandPermissionGuard` из `umbot/middleware`.

NLU — следующий слой, который влияет на выбор команды.

### Рецепт 15: Свой NLU-плагин

Плагин `plugins.nlu` заменяет или дополняет разбор платформы: добавляет интенты, подмешивает
результат внешнего сервиса. Слот вызывается до поиска команд и шагов, поэтому его результат
влияет на весь диалог. Синхронный провайдер не создаёт промис; асинхронный ожидается до
`nluTimeoutMs` (по умолчанию 5000 мс), а `signal` отменяет запрос по тайм-ауту.

```ts
import type { AppContext, Bot, INlu, IPlugin } from 'umbot';

export class MyNluPlugin implements IPlugin {
    init(appContext: AppContext, _bot: Bot): void {
        // Слот получает пятым аргументом контекст с signal — он нужен асинхронному
        // провайдеру; этот пример синхронный, поэтому аргумент не объявлен.
        appContext.plugins.nlu = (
            _text: string,
            platformNlu: INlu,
            _platform: string,
            _request: unknown,
        ): INlu => {
            return {
                ...platformNlu,
                intents: {
                    ...platformNlu.intents,
                    // Пустые slots ничего не ловят: замените их значениями своего интента.
                    custom: { slots: [] },
                },
            } as INlu;
        };
    }

    // Обязательная часть контракта IPlugin: вызывается при clearUse() и close().
    destroy(_bot: Bot): void {}
}

bot.use(new MyNluPlugin());
```

Если провайдер вернёт ошибку или не успеет за `nluTimeoutMs`, платформенный NLU сохраняется, а
ошибка пишется в лог. Некорректный результат тоже не применяется. Поэтому падение внешнего NLU
не ломает ответ пользователю, но и не подменяет разбор молча.

Локализация — ещё один слой, который работает уже с готовым текстом ответа.

### Рецепт 16: i18n-плагин

Слот `plugins.i18n` — низкоуровневый механизм перевода: конвейер ответа бота прогоняет
`ctx.text` через него после команды и перед `getContent()`. Это работает для любого контроллера,
включая `BaseBotController`, и не требует вызывать плагин вручную. Ограничение: слот не получает
контекст запроса, поэтому локаль на каждый запрос через него не вычислить.

```ts
import { type AppContext, type Bot, createPlugin } from 'umbot';

const translations: Record<string, Record<string, string>> = {
    ru: { hello: 'Привет!', bye: 'Пока!' },
    en: { hello: 'Hello!', bye: 'Bye!' },
};

// Слот не знает запрос: здесь язык зафиксирован константой.
const lang = 'ru';

export const i18nPlugin = createPlugin((appContext: AppContext, _bot: Bot): void => {
    appContext.plugins.i18n = (text: string): string => {
        // Нет ключа — возвращаем исходный текст, а не пустую строку.
        return translations[lang]?.[text] ?? text;
    };
});
```

В контроллере ничего делать не нужно: `this.text = 'hello'` превратится в «Привет!» на выходе.
Для каталогов, форм множественного числа и локали на каждый запрос используйте
[`createI18n`](#рецепт-23-локализация-на-несколько-языков-плагин-createi18n) — он подписывается
на `afterHandler` и передаёт в перевод контроллер.

Дальше — платформенное событие, которое не является командой.

### Рецепт 17: Telegram inline mode

Inline-режим — когда пользователь вызывает бота в строке ввода Telegram и получает список
результатов. Это событие `inline`, и для произвольных результатов отвечают методом
`answerInlineQuery()`. Если заполнить `ctx.text`/`ctx.tts`, адаптер сам отправит текстовую статью;
ручной вызов нужен, когда результаты отличаются от простого текста.

```ts
import { TelegramRequest } from 'umbot/plugins';

bot.addEvent('inline', async (ctx) => {
    // Событие 'inline' приходит только при inline_query в запросе.
    const req = ctx.requestObject as { inline_query?: { id: string; query: string } };
    if (!req.inline_query) return;

    const telegramApi = new TelegramRequest(ctx.appContext);
    await telegramApi.answerInlineQuery(req.inline_query.id, [
        {
            type: 'article',
            id: '1',
            title: 'Пример',
            input_message_content: { message_text: 'Привет из inline-режима!' },
        },
    ]);
    // Ответ уже отправлен платформенным методом — обычный ответ не нужен.
    ctx.skipAutoReply = true;
});
```

`answerInlineQuery()` — готовая обёртка над методом Bot API: она сама собирает
`inline_query_id` и `results`. Общий `call()` оставьте для методов без отдельной обёртки.
Событие поддерживает только Telegram; для остальных платформ обработчик не сработает.

Когда данных становится много и они не помещаются в `userData`, приложению нужна своя таблица.

### Рецепт 18: Свои таблицы приложения

`userData` хранит состояние разговора, но не подходит для общих сущностей: комнат, заказов,
заявок. Для них нужна своя таблица и модель. Модель описывает запись в коде приложения, а
`IDbTableSchema` — таблицу для адаптера: без описания SQL-адаптер не создаст колонки и индексы.

```ts
import type { IDbTableSchema } from 'umbot';

const ROOMS_TABLE: IDbTableSchema = {
    // Имя должно совпадать с tableName() модели RoomModel.
    tableName: 'Rooms',
    primaryKeyName: 'roomId',
    uniqueKeys: [],
    fields: {
        roomId: { type: 'string', maxLength: 32 },
        ownerId: { type: 'string', maxLength: 250 },
        data: { type: 'text' },
    },
    // По ownerId модель ищет комнаты владельца: без индекса это полный перебор.
    indexes: [['ownerId']],
};

bot.setAppConfig({ dbTables: [ROOMS_TABLE] });
```

При первом обращении к БД фреймворк подключает адаптер и передаёт ему встроенные таблицы вместе
с `dbTables`. `ensureSchema()` создаёт таблицу и индексы; в MongoDB индексы создаются сразу, а
коллекция появляется при первой записи. Повторный запуск использует уже готовую структуру. Сбой
подготовки схемы не останавливает бота: ошибка пишется в лог, а запросы к отсутствующей таблице
завершаются ошибкой базы.

Если приложение читает таблицу без входящих запросов, вызовите `bot.connect()` — он выполняет ту
же подготовку схемы. Отдельный скрипт деплоя и миграции — в
[рецепте 25](#рецепт-25-обновление-схемы-базы-данных).

Своя таблица — это данные приложения. Теперь — работа с ними без входящего запроса.

### Рецепт 19: Рассылка по расписанию

Еженедельный дайджест, напоминание «вы давно не заходили», очистка старых записей — работа без
входящего запроса. Встроенного планировщика нет: задачу запускает внешний cron, а скрипт
подключается к БД, делает работу и завершается. `setInterval` внутри бота не подходит для
нескольких реплик: таймер сработает в каждом процессе, и сообщение уйдёт несколько раз.

Пусть бот запоминает время последнего визита. `userData` всё равно сохраняется в конце каждого
запроса, поэтому достаточно обновить поле — отдельная запись на каждое сообщение не нужна:

```ts
bot.use(async (ctx, next) => {
    // Поле сохранится вместе с userData в конце запроса.
    ctx.userData.lastVisit = Date.now();
    // userId в UsersData — ключ разговора, для группы это userId_chatId.
    // Для рассылки сохраняем платформенный id отдельно.
    ctx.userData.notifyId = ctx.userId ?? '';
    await next();
});
```

Скрипт рассылки использует ту же настройку бота (адаптеры, БД, токены), но не запускает сервер.
Настройку удобно вынести в общий модуль:

```ts
// src/setup.ts — общая настройка; сервер вызывает createBot().start(...), скрипты — только createBot()
import { Bot } from 'umbot';
import { TelegramAdapter, MongoAdapter } from 'umbot/plugins';

export function createBot(): Bot {
    const bot = new Bot();
    bot.use(new TelegramAdapter(process.env.TELEGRAM_TOKEN));
    bot.use(new MongoAdapter());
    bot.setAppConfig({
        env: '.env',
        db: { host: process.env.DB_HOST ?? '', database: process.env.DB_NAME ?? 'umbot' },
    });
    return bot;
}
```

```ts
// src/jobs/comeBack.ts — раз в сутки: «вы давно не заходили»
import { UsersData } from 'umbot';
import { T_TELEGRAM } from 'umbot/plugins';
import { createBot } from '../setup';

const WEEK = 7 * 24 * 60 * 60 * 1000;

async function main(): Promise<void> {
    const bot = createBot();
    try {
        if (!(await bot.connect())) {
            throw new Error('Нет подключения к БД');
        }
        // userData хранится в таблице UsersData: поле data — JSON-строка.
        const res = await new UsersData(bot.getAppContext()).where({ platform: T_TELEGRAM });
        const rows = res.status && Array.isArray(res.data) ? res.data : [];
        const sleepers = rows
            .map((row) => {
                const data = typeof row.data === 'string' ? JSON.parse(row.data) : row.data;
                return {
                    // row.userId — ключ разговора; для группы он не платформенный id.
                    id: String(data?.notifyId ?? ''),
                    lastVisit: Number(data?.lastVisit ?? 0),
                };
            })
            .filter((row) => row.id && row.lastVisit > 0 && Date.now() - row.lastVisit > WEEK)
            .map((row) => row.id);

        // broadcast соблюдает sendLimit адаптера: рассылка не упирается в 429.
        const { sent, failed } = await bot.broadcast(
            sleepers,
            { text: 'Давно не виделись! Загляните — у нас новые задания.', buttons: ['Играть'] },
            T_TELEGRAM,
        );
        console.log(`Доставлено ${sent.length}, не доставлено ${failed.length}`);
    } finally {
        // close() закрывает БД: без него открытый пул держит процесс.
        await bot.close();
    }
}

main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
});
```

Запуск — любым планировщиком, по одному экземпляру на расписание:

```bash
# crontab: каждый день в 12:00
0 12 * * * cd /app && node dist/jobs/comeBack.js >> logs/jobs.log 2>&1
```

**Распределённая блокировка.** Если cron срабатывает на нескольких репликах или может
запуститься дважды, задачу защищает блокировка на время выполнения: Redis `SET key value NX PX
ttl`, lease-строка в БД (`UPDATE ... WHERE locked_until < now`) или `SELECT ... FOR UPDATE SKIP
LOCKED`. Блокировка не заменяет идемпотентность: упавший процесс отпускает lease по TTL, а
повторный запуск должен видеть по журналу/ключу выполнения, что работа уже сделана
([рецепт 28](#рецепт-28-заявка-с-ttl-и-конкурентным-подтверждением)). Официальные пакеты
координации `umbot-redis-coordination` и `umbot-db-coordination` реализуют `IDeliveryDedup` и
`ITurnQueue` для вебхука и очереди запросов (`bot.setCoordination`), но планировщик в ядре не
входит и задачи по времени не запускает — блокировку для них берите из БД, Redis или
отдельного сервиса.

- Скрипт завершается сам: `broadcast` дожидается всех отправок, `close()` закрывает БД.
  `process.exit()` не нужен.
- Таблица `UsersData` читается целиком — нормально для тысяч пользователей. Для большой базы
  выбирайте записи на стороне БД: `query()` с условием по полю времени или своя таблица
  подписчиков с индексом ([рецепт 18](#рецепт-18-свои-таблицы-приложения)).
- Повторный запуск не должен слать сообщение второй раз: отметьте отправку (`onResult` у
  `broadcast`) или выбирайте по окну времени, как здесь.
- Где запускать задачи и почему не `setInterval` внутри бота с несколькими репликами —
  [Развертывание, «Фоновые задачи»](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/deployment#фоновые-задачи-cron-таймеры-рассылки).

Не вызывайте `connect()` у самого адаптера: ядро о таком подключении не знает, `bot.close()` его
не закроет, а первый запрос подключится повторно.

Навигация по нескольким экранам — тоже задача, которую лучше описать один раз.

### Рецепт 20: Меню из экранов

Меню «Главная → Тарифы / Вопросы → Назад» — набор экранов: у каждого текст и кнопки-переходы.
`bot.defineMenu` собирает его из описания: добавляет «Назад» экранам с родителем, понимает и
нажатие кнопки, и её название, сказанное голосом или написанное текстом. Вручную пришлось бы
поддерживать таблицу переходов, кнопки и разбор подписей.

```ts
const menu = bot.defineMenu('main', {
    screens: {
        home: {
            text: 'Чем помочь?',
            buttons: [
                { title: 'Тарифы', to: 'prices' },
                { title: 'Вопросы', to: 'faq' },
                { title: 'Сайт', url: 'https://example.com' },
            ],
        },
        prices: {
            // Функция получает контроллер: текст может зависеть от userData.
            text: (ctx) =>
                `Ваш тариф: ${String(ctx.userData.plan ?? 'Базовый')}. Премиум — 299 ₽ в месяц.`,
            parent: 'home', // появится кнопка «Назад»
        },
        faq: {
            text: 'Частые вопросы:',
            buttons: [{ title: 'Оплата', to: 'faq_pay' }],
            parent: 'home',
        },
        faq_pay: { text: 'Принимаем карты и СБП.', parent: 'faq' },
    },
});

bot.addCommand('menu', ['меню', '/start'], (_, ctx) => menu.show(ctx));
```

- Нажатие работает, если запрос не перехвачен активным шагом или формой: экран, куда ведёт
  кнопка, записан в её payload, но приоритет у шага. Меню не ломается,
  если пользователь между нажатиями написал что-то другое.
- Название кнопки («тарифы», «назад») узнаётся только среди кнопок показанного экрана; остальной
  текст уходит обычным командам — «назад» в меню и «назад» в форме не мешают друг другу.
- Кнопка экрана может вести не на экран, а в действие:
  `{ title: 'Купить', payload: buy.payload({ id: 7 }) }`, где `buy` — `bot.defineAction`.
- Экран с карточками или длинным списком использует `onShow: (ctx) => { ... }` — он вызывается
  после текста и кнопок (`Navigation` — [рецепт 6](#рецепт-6-пагинация)).
- Из любого обработчика вернуть пользователя в меню — `menu.show(ctx, 'home')`, кнопка перехода
  вне меню — `ctx.buttons.addBtn('В меню', '', menu.payload('home'))`.
- Имена меню и экранов входят в payload кнопки (Telegram принимает до 64 байт) — держите их
  короткими; о слишком длинных `defineMenu` предупредит в логе.

Все параметры — в
[справочнике API](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/api-reference#меню-из-экранов-definemenu).

## Интеграции, для которых нужен код приложения

Рецепты выше собираются из публичного API. В этом разделе — сценарии, где umbot даёт точку
подключения, а правила работы с внешним сервисом, хранилищем или протоколом задаёт приложение.
Поэтому здесь важнее граница ответственности: что уже есть в фреймворке, а что пишется руками.

### Serverless-деплой (Yandex Cloud Functions, AWS Lambda)

В serverless нет постоянно живущего HTTP-сервера, поэтому `bot.start()` не подходит: функция
получает событие целиком. `bot.webhookEvent(body, headers, clientIp, options)` проверяет подпись
вебхука и возвращает готовый `{ statusCode, body, headers? }` для облачной функции. Ingress
(`handleIngress`) для POST включается автоматически, если его реализует хотя бы один адаптер;
для GET-challenge и URL-маршрутов передайте четвёртым аргументом `{ method, url }`.

Передавайте исходное тело строкой или `Buffer`. Если платформа распознана, её адаптер реализует
`handleIngress`, но ingress не принял запрос, метод вернёт `500` — это защита от обхода проверки
подписи, а не повод переходить на JSON-путь. Проект с готовым обработчиком и скриптом деплоя
генерирует `npx umbot create from-flow flow.json --usecloud`; ручной обработчик — в
[Развертывании](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/deployment#serverless).

Где бы ни выполнялся код, вход пользователя остаётся отдельной задачей — его проводит платформа
авторизации.

### Account linking с backend-интеграцией

Полный flow авторизации:

1. Пользователь говорит «авторизоваться».
2. Контроллер ставит `this.isAuth = true`.
3. Фреймворк отправляет `start_account_linking` — Яндекс открывает браузер.
4. Браузер редиректит на backend приложения.
5. Backend генерирует `access_token` и редиректит обратно в Яндекс с этим токеном.
6. Алиса присылает отдельный запрос с `account_linking_complete_event: true`:
    - в этом запросе `ctx.userEvents.auth.status === true`;
    - `ctx.userToken` в этом запросе **ещё null**.
7. В следующих регулярных запросах Алиса присылает `session.user.access_token`, и
   `ctx.userToken` заполняется.

Backend между шагами 4–5 в фреймворке не реализован: это часть приложения, которая проверяет
пользователя и выпускает токен. Без неё шаг 6 не наступит, поэтому начинать интеграцию стоит с
backend, а не с команды. Готовый обработчик события — в
[рецепте 8](#рецепт-8-авторизация-алисы-полный-flow).

Авторизация открывает доступ, но не снимает ограничения платформы на ресурсы.

### Quota management для медиа Алисы

Фреймворк кэширует загруженные медиа, но не показывает оставшуюся квоту (1 ГБ на аккаунт).
Проверить её можно через `YandexImageRequest.checkOutPlace()` — например, в задаче мониторинга,
чтобы предупредить заранее, а не получить отказ на загрузке в ответе пользователю.

```ts
import { YandexImageRequest } from 'umbot/plugins';

// Порядок аргументов конструктора: oauth, skillId, appContext.
// null вместо oauth — взять токен из appConfig.tokens.alisa.token.
const req = new YandexImageRequest(null, 'skill_id', bot.getAppContext());

// При необходимости токен можно задать явно; setOAuth добавит префикс «OAuth » сам.
req.setOAuth('y0_AgAAAA...');

const res = await req.checkOutPlace();
if (res) {
    // used и total приходят в байтах.
    console.log(`Used: ${res.used} / Total: ${res.total}`);
}
```

Квота касается медиа. Дальше — голосовое подтверждение, где платформа сама распознаёт «да» и
«нет».

### Использование `YANDEX.CONFIRM` / `YANDEX.REJECT` для yes/no диалогов

Алиса распознаёт «да» и «нет» как встроенные интенты — их не нужно описывать в Яндекс.Диалогах.
Это удобно для подтверждений: пользователь отвечает голосом, а приложение не разбирает текст
самостоятельно.

```ts
import { BotController } from 'umbot';

class ConfirmationController extends BotController {
    public action(): void {
        const text = this.userCommand ?? '';
        if (this.nlu.isIntentConfirm(text)) {
            this.text = 'Подтверждено.';
        } else if (this.nlu.isIntentReject(text)) {
            this.text = 'Действие отменено.';
        }
    }
}
```

Если платформа не знает этих интентов, проверка просто вернёт `false` — код останется
работоспособным, но подтверждение придётся обрабатывать обычной командой.

Голосовые интенты решают вопрос «да/нет». Когда меняются несколько записей сразу, нужна
транзакция.

### Транзакция MongoDB

Когда несколько записей должны измениться вместе, передайте операции в транзакцию драйвера.
`UsersData.save()` проверяет наличие строки перед вставкой или обновлением, но эта
последовательность сама по себе не выполняет несколько операций в общей транзакции: при сбое
между ними часть данных уже сохранена.

```ts
import type { ClientSession, Db } from 'mongodb';
import type { MongoAdapter } from 'umbot/plugins';

async function runTransaction(
    adapter: MongoAdapter,
    write: (db: Db, session: ClientSession) => Promise<void>,
): Promise<boolean> {
    const result = await adapter.query(async (client, db) => {
        const session = client.startSession();
        try {
            // Все операции write должны получить session — иначе они вне транзакции.
            await session.withTransaction(() => write(db, session));
            return { status: true, data: { committed: true } };
        } finally {
            await session.endSession();
        }
    });
    // null — адаптер записал причину в лог; транзакция не подтверждена.
    return result != null;
}
```

`write` — операции приложения. При успехе `adapter.query()` отдаёт поле `data`; в примере это
`{ committed: true }`. Если запрос завершился ошибкой, адаптер пишет её в журнал и возвращает
`null`.

Данные согласованы. Следующая задача — увидеть сбой, когда он произойдёт.

### Логирование в Sentry/Datadog

Внешняя система принимает ошибки через `setLogger`. Важно передавать `meta`: в нём уже есть
безопасные поля и маскированные секреты, а стек и контекст помогут воспроизвести сбой.

```ts
bot.setLogger({
    error: (msg, meta) => Sentry.captureException(new Error(msg), { extra: meta }),
    warn: (msg, meta) => Sentry.captureMessage(msg, 'warning', { extra: meta }),
    // ...
});
```

Логи — один канал наблюдаемости. Другой — уведомления, которые приложение отправляет само.

### WebSocket-уведомления

В фреймворке нет WebSocket-сервера: он не нужен для вебхуков платформ. Если у приложения есть
свой WS-сервер, отправляйте сообщения через `bot.send(userId, text, platform)` из обработчика
WS-события. Обратный путь — входящее сообщение из WS — проводите через `bot.webhookEvent()` с
синтетическим запросом платформы, чтобы сохранить команды, состояние и дедупликацию.

Уведомление — один получатель. Игра на двоих требует общего состояния для нескольких.

### Игра на двоих: общее состояние и тайм-аут хода

`userData` у каждого пользователя свой, поэтому партию (доска, чей ход, срок хода) храните в
своей таблице ([рецепт 18](#рецепт-18-свои-таблицы-приложения)), а в `userData` игрока — только
id партии. Ответ ходившему — обычный `ctx.text`, сопернику — `bot.send()`:

```ts
// GameModel, renderBoard, opponentOf, finishGame — код приложения.
const move = bot.defineAction<{ cell: number }>('move');

move.handle(async (data, ctx) => {
    // Своя модель: gameId, board, turn, playerX, playerO, deadline.
    const game = new GameModel(ctx.appContext);
    if (!(await game.whereOne({ gameId: String(ctx.userData.gameId) }))) {
        return 'Партия не найдена';
    }
    if (Date.now() > Number(game.state.deadline)) {
        // Срок проверяется при каждом запросе — отдельный таймер не нужен.
        return finishGame(game, 'Время на ход вышло');
    }
    if (game.state.turn !== String(ctx.userId)) {
        return 'Сейчас ход соперника';
    }
    // ... проверить клетку, записать ход, передать очередь, deadline = Date.now() + 30_000
    await game.update();
    ctx.text = renderBoard(game);
    const delivered = await bot.send(
        opponentOf(game, ctx.userId),
        { text: renderBoard(game) },
        ctx.appType!,
    );
    if (delivered === false) {
        // Соперник заблокировал бота — не держим партию открытой.
        await finishGame(game, 'Соперник недоступен');
    }
});
```

- **Тайм-аут — не `setTimeout`.** Таймер живёт в памяти процесса: он теряется при рестарте, в
  serverless каждый вызов может попасть в новый экземпляр, а в нескольких репликах сработает не
  там. Храните срок (`deadline`) в записи партии и проверяйте при каждом входящем запросе, а
  брошенные партии закрывайте задачей по расписанию
  ([рецепт 19](#рецепт-19-рассылка-по-расписанию)).
- **Несколько реплик.** Два игрока могут попасть в разные процессы одновременно. Проверку «чей
  ход» и запись хода выполните одной операцией БД: в MongoDB подойдёт `updateOne` с условием
  `{ gameId, turn }` через `query()`. Если один ход меняет несколько записей, используйте
  [транзакцию MongoDB](#транзакция-mongodb).
- **Тесты.** Два игрока в `BotTest` — чередуйте `bot.simulate(текст, { userId: 'a' })` и
  `{ userId: 'b' }`, а `bot.send` замените моком (`jest.spyOn(bot, 'send')`).
- **Голосовые платформы** написать сопернику не могут: на Алисе и Марусе ход соперника игрок
  узнает только своим следующим запросом.

Партия меняет сообщение на месте. Тот же приём нужен везде, где ответ устаревает.

### Редактирование отправленного сообщения

В едином API ссылку на доставленное сообщение возвращают `bot.sendTo()` и `bot.replyTo()`, а
правят её `bot.editMessage()` и `bot.deleteMessage()`. Telegram правит текст и inline-клавиатуру,
VK — только текст, MAX — текст и клавиатуру; платформа без возможности честно отклоняется
`BotUnsupportedError`. Для
сообщения, с которым пользователь взаимодействует прямо сейчас (нажатие кнопки), готовая ссылка —
`ctx.messageRef`. В играх и счётчиках доска меняется на месте:

```ts
bot.addAction('refresh', async (_, ctx) => {
    const text = `Обновлено в ${new Date().toLocaleTimeString('ru-RU')}`;
    const ref = ctx.messageRef; // ссылка на сообщение с нажатой кнопкой
    if (!ref) {
        // Платформа не дала id сообщения — отправим новым сообщением.
        ctx.text = text;
        return;
    }
    const edited = await bot.editMessage(ref, text);
    if (edited) {
        // Пустой текст закрывает «часики» на кнопке Telegram.
        await ctx.api?.answerCallback('');
        ctx.skipAutoReply = true; // сообщение уже обновлено — новое не отправлять
    } else {
        // Не вышло (причина в логе) — отправим новым сообщением.
        ctx.text = text;
    }
});
```

Проактивные доски (счётчик игры, который живёт без пользователя) строятся так же:
`const ref = await bot.sendTo({ platform: 'telegram', chatId }, 'Счёт: 0')` — позже
`bot.editMessage(ref, 'Счёт: 1')`.

Платформенные вызовы остаются для того, чего в едином API нет (например, заменить
inline-клавиатуру отредактированного сообщения в Telegram): `editMessageText` через
`TelegramRequest.call(метод, chatId, параметры)`. Так же вызывается любой метод Bot API без
отдельной обёртки (`pinChatMessage`, `sendInvoice`):

```ts
import { TelegramRequest } from 'umbot/plugins';

// Данные входящего запроса адаптер хранит под ключом платформы.
const telegramData = (ctx.platformOptions.requestData?.telegram ?? {}) as {
    chatId?: string | number;
};
const chatId = telegramData.chatId ?? ctx.userId;
const result = await new TelegramRequest(ctx.appContext).call('editMessageText', String(chatId), {
    message_id: ctx.messageId, // у нажатия кнопки — id сообщения с этой кнопкой
    text,
    reply_markup: { inline_keyboard: [[{ text: 'Обновить', callback_data: 'refresh' }]] },
});
```

В MAX для нажатий на кнопки есть опция адаптера
`new MaxAdapter(token, { max_callback_edit_message: true })` — ответ заменяет сообщение с
кнопкой без явного редактирования. `call()` берёт токен из настроек бота, держит тайм-аут и при
ошибке возвращает `null`, записав причину в лог (токен в логе маскируется).

Редактирование — про интерфейс. Оплата — про бизнес-операцию, которая начинается вне бота.

### Платежи и подписка

Платёжных API (Telegram Payments, VK Pay) в едином API нет: условия оплаты слишком разные.
Работающая на всех платформах схема:

1. Кнопка-ссылка на страницу оплаты: `ctx.buttons.addLink('Оплатить', checkoutUrl)`, где в
   `checkoutUrl` — id пользователя и платформа, подписанные backend, чтобы их нельзя было
   подменить.
2. Платёжный сервис присылает вебхук об оплате в backend — не в бот.
3. Backend записывает подписку в свою таблицу (пользователь, платформа, дата окончания, id
   платежа) и сообщает пользователю: `bot.send(userId, 'Оплата получена, премиум включён', platform)`.
4. Платный раздел проверяет дату окончания (`until > Date.now()`), а не флаг: просрочка
   отработает на первом же запросе без фоновых задач. Удобно сделать это middleware, который не
   вызывает `next()` для платных команд без подписки
   (как писать свои — в [Middleware](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/middleware)).

Платёж — деньги; следующий слой — язык, на котором приложение говорит с пользователем.

### i18n с плюрализацией

Для типовых случаев используйте готовый плагин `createI18n` из `umbot/plugins`: каталоги
переводов по локалям, формы множественного числа через `Intl.PluralRules` (для русского
one/few/many) и предсказуемый fallback (`ru-RU` → `ru` → `fallbackLocale`). Разбор и пример —
в [рецепте 23](#рецепт-23-локализация-на-несколько-языков-плагин-createi18n) и
[GUIDE](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/GUIDE#переводы-и-локаль).

Внешние библиотеки (`i18next`, `@formatjs/intl`) берите, когда нужны функции сверх этого
(ICU-сообщения, загрузка каталогов по сети). Подключите их в слот `i18n` — конвейер ответа
пропустит `ctx.text` через него перед отправкой, для любого контроллера (см. рецепт 16):

```ts
import i18next from 'i18next';
import { createPlugin } from 'umbot';

bot.use(
    createPlugin((appContext) => {
        // Локаль зафиксирована: слот не получает контекст запроса.
        appContext.plugins.i18n = (text: string) => i18next.t(text, { lng: 'ru' });
    }),
);
```

Локализация переводит текст. Дальше — картинка, которую пользователь присылает ссылкой.

### Загрузка изображений по URL на лету

Если пользователь прислал URL картинки и её нужно отправить обратно, есть два пути. Если
обработка не нужна, передайте URL прямо в `card.addImage` — фреймворк скачает и отправит его
сам. Если картинку нужно скачать, проверить размер и обработать, используйте
`downloadAttachmentFile`: встроенный транспорт проверяет адрес, блокирует приватные и
зарезервированные хосты и держит тайм-аут. Обычный `fetch(userUrl)` так не умеет — им можно
случайно открыть внутренний сервис (SSRF).

```ts
import { promises as fsPromises } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { downloadAttachmentFile } from 'umbot/plugins';

bot.addCommand('repost', ['репост'], async (_, ctx) => {
    // В originalUserCommand входит триггер «репост»: оставляем только ссылку.
    const userUrl = (ctx.originalUserCommand ?? '').replace(/^репост[:\s]+/i, '').trim();
    const buf = await downloadAttachmentFile(ctx.appContext, userUrl, {
        // 10 МБ хватит для фото; больший файл не скачиваем и говорим об этом.
        maxBytes: 10 * 1024 * 1024,
        timeoutMs: 3000,
    });
    if (!buf) {
        ctx.text = 'Не удалось скачать картинку: ссылка недоступна или файл слишком большой.';
        return;
    }
    // card.addImage принимает путь: сохраняем во временный файл.
    const tmpPath = join(tmpdir(), `umbot-${String(ctx.userId)}-${Date.now()}.jpg`);
    await fsPromises.writeFile(tmpPath, buf);
    ctx.card.addImage(tmpPath, 'Загружено');
    ctx.text = 'Вот ваша картинка.';
});
```

Временный файл удаляйте после отправки: например, периодической задачей
([рецепт 19](#рецепт-19-рассылка-по-расписанию)) или своим хуком `afterResponse`. Не удаляйте
его сразу в обработчике — адаптер загрузит файл только при формировании ответа.

Картинка — один элемент ответа. Когда элементов много, нужна навигация.

### Alice-специфичный сценарий: показать список с пагинацией и обработать выбор

Для списка с пагинацией используйте `Navigation` и `card.addImage` — это тот же приём, что в
[рецепте 6](#рецепт-6-пагинация), но элементы списка показаны карточками. Отдельного
платформенного API не нужно: `Navigation` режет данные, `card` рисует текущую страницу.

```ts
import { BotController, Navigation, type Bot, type IUserData } from 'umbot';

interface PlantCatalogData extends IUserData {
    page?: number;
}

const plants = ['Монстера', 'Фикус', 'Сансевиерия', 'Алоэ', 'Кактус', 'Папоротник'];
// Слоты команд сравниваются с userCommand в нижнем регистре, поэтому для поиска
// регистрируем названия в нижнем регистре, а в карточках показываем оригинальные.
const plantSlots = plants.map((plant) => plant.toLowerCase());
// По 2 карточки на страницу — помещаются в ответ Алисы и не упираются в лимит элементов.
const nav = new Navigation<string>(2);

export function registerPlantCatalog(bot: Bot): void {
    bot.addCommand(
        'catalog',
        ['каталог', 'дальше', 'назад'],
        (userCommand, ctx: BotController<PlantCatalogData>) => {
            ctx.userData.page ??= 0;
            nav.thisPage = ctx.userData.page;
            const page = nav.getPageElements(plants, userCommand || '');
            ctx.userData.page = nav.thisPage;

            ctx.text = 'Выберите растение:';
            for (const plant of page) {
                // На Алисе адаптер сам превратит элементы в ItemsList/ImageGallery;
                // URL должен быть доступен платформе по HTTPS.
                ctx.card.addImage(`https://example.com/plants/${plant}.jpg`, plant, 'В наличии');
            }
            for (const caption of nav.getPageNav()) {
                ctx.buttons.addBtn(caption);
            }
            const info = nav.getPageInfo();
            if (info) ctx.buttons.addBtn(info);
        },
    );

    bot.addCommand(
        'plant_info',
        plantSlots,
        (userCommand, ctx: BotController<PlantCatalogData>) => {
            nav.thisPage = ctx.userData.page ?? 0;
            // Ищем только на текущей странице: название с другой страницы не выберется.
            const selected = nav.selectedElement(plants, userCommand || '', []);
            ctx.text = selected ? `Выбрано: ${selected}` : 'Такого растения нет на странице.';
        },
    );
}
```

## Сценарии из нескольких компонентов

Некоторые задачи собираются из нескольких возможностей: потоковый ответ, метрики, локализация,
история с LLM, миграция схемы, меню без фабрик, темы Telegram, конкурентное подтверждение и
внешний протокол доставки. Они показывают, как компоненты стыкуются между собой, и какие
ограничения остаются у приложения.

<a id="рецепт-21-потоковый-ответ-llm-с-печатает-и-отменой"></a>

### Рецепт 21: Потоковый ответ LLM с «печатает» и отменой

Долгий ответ неудобно отправлять одним сообщением: пользователь не видит прогресса. `bot.streaming`
делает один пост и обновляет его не чаще `updateIntervalMs` (по умолчанию 2000 мс), а
`autoTyping` показывает «печатает» с момента приёма запроса. Отмена через `AbortSignal`
останавливает правки, если ответ больше не нужен.

```ts
bot.setAppConfig({ autoTyping: true }); // «печатает» показывает ядро при приёме запроса

// Поток модели: в приложении здесь ответ LLM или другого медленного сервиса.
async function* answer(question: string): AsyncGenerator<string> {
    // Фрагменты могут приходить по сети; для примера — два куска.
    yield 'Секунду, ';
    yield `ищу ответ на «${question}»…`;
}

bot.addCommand('ask', ['спроси'], async (_, ctx) => {
    const stream = bot.streaming(ctx, { updateIntervalMs: 2000 }); // темп правок платформы
    for await (const chunk of answer(ctx.userCommand ?? '')) {
        // append синхронный и не бросает: отказ промежуточной правки уйдёт в лог.
        stream.append(chunk);
    }
    // finish() доставляет финальный текст всегда; ошибка отправки — в вызывающий код.
    // В голосовом навыке возвращает null и записывает буфер в текущий ответ.
    await stream.finish();
});
```

- Чат-платформа без правки сообщений (например, Viber) получает buffered fallback: текст
  уйдёт в `finish()` одним или несколькими сообщениями по лимиту, код обработчика не меняется.
- Финальный текст длиннее лимита платформы `finish()` делит на несколько сообщений. Отказ
  финальной правки или отправки (текста или куска) бросает `BotPlatformError`, а не теряется
  молча.
- В голосовом навыке `bot.streaming(ctx)` пишет буфер в текущий ответ (`ctx.text`), а
  `finish()` возвращает `null`: дождитесь его до возврата из обработчика.
- Сбой API приходит типизированной ошибкой `BotPlatformError` (`kind`, `retryAfterMs`) — см.
  [справочник](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/api-reference#ошибки-платформ-botplatformerror).
- Отмена: передайте в `bot.streaming(ctx, { signal })` сигнал `AbortController`; после `abort()`
  новые правки не выполняются.
- Готовый запускаемый пример — `examples/skills/streaming`.

Поток показывает, что происходит во время одного ответа. Метрики показывают, что происходит со
всем приложением.

### Рецепт 22: Экспорт метрик в Prometheus

Метрики нужны, чтобы видеть RPS, длительность поиска и отказы доставки без чтения логов.
Готовый экспортер ниже копит длительности (сумма + количество) и счётчики из `metric()` логгера и
отдаёт их в текстовом формате Prometheus по `GET /metrics`. Внешних зависимостей нет.

```ts
// metricsExporter.ts
import { createServer, type Server } from 'node:http';

/** Экранирует значение label для текстового формата Prometheus. */
function escapeLabel(value: unknown): string {
    return String(value).replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n');
}

/** Имя метрики Prometheus: [a-zA-Z_:][a-zA-Z0-9_:]*. */
function normalizeMetricName(raw: string): string {
    const name = raw.replace(/[^a-zA-Z0-9_:]/g, '_');
    return /^[a-zA-Z_:]/.test(name) ? name : `_${name}`;
}

/** Имя label Prometheus: [a-zA-Z_][a-zA-Z0-9_]*. */
function normalizeLabelName(raw: string): string {
    const name = raw.replace(/[^a-zA-Z0-9_]/g, '_');
    return /^[a-zA-Z_]/.test(name) ? name : `_${name}`;
}

interface IDurationSeries {
    sum: number;
    count: number;
}

export class MetricsExporter {
    // Ключ серии — «имя|labels»; имя и labels восстанавливаются при рендере.
    readonly #durations = new Map<string, IDurationSeries>();
    readonly #counters = new Map<string, number>();
    readonly #server: Server;

    constructor(port?: number) {
        this.#server = createServer((_req, res) => {
            res.setHeader('Content-Type', 'text/plain; charset=utf-8');
            res.end(this.render());
        });
        // Без порта экземпляр только копит метрики — режим serverless.
        if (port !== undefined) {
            this.#server.listen(port);
        }
    }

    /** Закрывает HTTP-сервер: подключается как destroy плагина — см. ниже. */
    destroy(): void {
        if (this.#server.listening) {
            this.#server.close();
        }
    }

    /** Длительность (`_ms`) — сумма и количество, остальное — счётчик. */
    handle(name: string, value: unknown, labels: Record<string, unknown>): void {
        const metricName = normalizeMetricName(name);
        const series = Object.entries(labels)
            .map(([key, label]) => `${normalizeLabelName(key)}="${escapeLabel(label)}"`)
            .join(',');
        const id = `${metricName}|${series}`;
        if (typeof value === 'number' && metricName.endsWith('_ms')) {
            const bucket = this.#durations.get(id) ?? { sum: 0, count: 0 };
            bucket.sum += value;
            bucket.count += 1;
            this.#durations.set(id, bucket);
            return;
        }
        // Счётчики (QUEUE_DROPPED, WEBHOOK_ACK_EARLY, …) и START_WEBHOOK:
        // частота START_WEBHOOK — это RPS бота.
        this.#counters.set(id, (this.#counters.get(id) ?? 0) + 1);
    }

    /** Текущие серии в текстовом формате Prometheus. */
    render(): string {
        // Exposition format требует один # TYPE на семейство метрик;
        // все серии с разными labels идут после него.
        const families = new Map<string, { type: 'counter' | 'summary'; lines: string[] }>();
        const addLine = (name: string, type: 'counter' | 'summary', line: string): void => {
            const family = families.get(name) ?? { type, lines: [] };
            family.lines.push(line);
            families.set(name, family);
        };
        for (const [id, count] of this.#counters) {
            const sep = id.indexOf('|');
            const name = id.slice(0, sep);
            const series = id.slice(sep + 1);
            addLine(name, 'counter', `${name}${series ? `{${series}}` : ''} ${count}`);
        }
        for (const [id, { sum, count }] of this.#durations) {
            const sep = id.indexOf('|');
            const name = id.slice(0, sep);
            const series = id.slice(sep + 1);
            const suffix = series ? `{${series}}` : '';
            addLine(name, 'summary', `${name}_sum${suffix} ${sum}`);
            addLine(name, 'summary', `${name}_count${suffix} ${count}`);
        }
        const lines: string[] = [];
        for (const [name, family] of families) {
            lines.push(`# TYPE ${name} ${family.type}`, ...family.lines);
        }
        return lines.join('\n');
    }

    /** Снимок для push-модели: счётчики и суммы длительностей. */
    snapshot(): Record<string, number> {
        const result: Record<string, number> = {};
        for (const [id, count] of this.#counters) {
            result[id] = count;
        }
        for (const [id, { sum, count }] of this.#durations) {
            result[`${id}|sum`] = sum;
            result[`${id}|count`] = count;
        }
        return result;
    }
}

// Подключение: metric() передаёт уже маскированные name и labels (секреты скрыты),
// поэтому экспортеру достаточно экранировать спецсимволы формата Prometheus.
const exporter = new MetricsExporter(9100);

bot.setLogger({
    metric: (name: string, value: unknown, labels) => {
        exporter.handle(name, value, labels ?? {});
    },
});
// destroy закроет HTTP-сервер при bot.close() — рестарт не оставит висящий порт.
bot.use({ init: (): void => undefined, destroy: (): void => exporter.destroy() });
```

Ограничения и безопасность:

- Метрики включаются только при `setLogger({ metric: … })` — без него экспортер молчит.
- Label `url` метрики `REQUEST` уникален на каждый вызов API — кардинальность серий взлетит.
  В рецепте он не фильтруется сознательно (показывает механику); для продакшена отфильтруйте
  `url` из labels или агрегируйте по `method` и `status`.
- `/metrics` открыт без авторизации — слушайте отдельным портом и закрывайте файрволом; в ответе
  только агрегаты, секретов там нет.
- Данные живут в памяти процесса и обнуляются при рестарте — Prometheus сам переживает
  перезапуски экспортера.

**Serverless (Yandex Cloud Functions):** постоянного порта нет — используйте push-модель:
копите те же суммы и счётчики, а выгружайте их HTTP-вызовом в своё хранилище в `destroy`
плагина (он дождётся промиса при `bot.close()`):

```ts
// Постоянного порта нет: экземпляр без порта только копит счётчики.
const exporter = new MetricsExporter();
bot.setLogger({
    metric: (name: string, value: unknown, labels) => {
        exporter.handle(name, value, labels ?? {});
    },
});

bot.use({
    init: (): void => undefined,
    destroy: async (): Promise<void> => {
        await fetch(process.env.METRICS_URL as string, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(exporter.snapshot()),
            signal: AbortSignal.timeout(2000),
        });
    },
});
```

Метрики отвечают на вопрос «сколько». Дальше — «на каком языке».

### Рецепт 23: Локализация на несколько языков (плагин createI18n)

`createI18n` — готовый плагин локализации: каталоги переводов, формы множественного числа через
встроенный `Intl.PluralRules` и предсказуемый fallback локалей (`ru-RU` → `ru` → fallback →
локаль по умолчанию). Внешних зависимостей нет. Механику низкоуровневого слота `plugins.i18n`
показывает [рецепт 16](#рецепт-16-i18n-плагин); сигнатуры — в JSDoc `createI18n`.

```ts
// i18n.ts — каталог и плагин приложения
import type { BotController } from 'umbot';
import { createI18n } from 'umbot/plugins';

// Один резолвер локали на всё приложение: пригодится и для подписей кнопок.
export const localeOf = (ctx: BotController): string => String(ctx.userData.locale ?? 'ru');

export const i18n = createI18n({
    catalogs: {
        ru: {
            'menu.title': 'Главное меню',
            'cart.items': {
                // Формы выбирает Intl.PluralRules по параметру count.
                one: 'В корзине {count} товар',
                few: 'В корзине {count} товара',
                many: 'В корзине {count} товаров',
                other: 'В корзине {count} товара',
            },
        },
        en: {
            'menu.title': 'Main menu',
            'cart.items': { one: '{count} item in cart', other: '{count} items in cart' },
        },
    },
    defaultLocale: 'ru',
    translateResponses: true, // авто-перевод ответов
    getLocale: localeOf, // локаль вычисляется на каждый turn
});

bot.use(i18n); // t() доступен сразу
```

```ts
// Ключ в ctx.text переведёт плагин; параметры и подписи кнопок — вручную.
bot.addCommand('menu', ['меню'], (_, ctx) => {
    ctx.text = 'menu.title'; // авто-перевод под локаль запроса
});

bot.addCommand('cart', ['корзина'], (_, ctx) => {
    const locale = localeOf(ctx); // тот же резолвер, что в getLocale
    ctx.text = i18n.t('cart.items', { count: ctx.userData.cartSize ?? 0 }, locale);
    ctx.buttons.addBtn(i18n.t('menu.title', {}, locale));
});
```

- **Авто-перевод по локали запроса** — `translateResponses: true` вместе с `getLocale`: плагин
  подписывается на стадию `afterHandler` и переводит `ctx.text` на локаль, которую вернул
  резолвер. Слот `plugins.i18n` при этом не занимается, перевод выполняется один раз. Резолвер
  получает контроллер (`userData`, `requestObject`, `userId`, `appType`). `null`/`undefined` —
  перевод в `defaultLocale`; ошибка резолвера логируется, ответ уходит без перевода. Помните,
  что `userData` — данные разговора: в группе у каждого участника свой ключ `userId_chatId`,
  поэтому «общий» язык группы получится только при явном `conversationKey`. Личный язык
  пользователя храните отдельно по `ctx.userId`.
- **Без `getLocale`**: авто-перевод идёт через слот `plugins.i18n` и всегда в `defaultLocale` —
  слот не получает контекст запроса. Для многоязычного каталога плагин предупреждает об этом при
  подключении. Чужой слот не перезаписывается.
- **Авто-перевод работает для любого контроллера**: с `getLocale` — в стадии `afterHandler`,
  без него — в конвейере ответа (`Bot.#getPlatformContent`). Свой контроллер, унаследованный от
  `BotController`, получает переведённый `ctx.text` без вызова `super.action(...)`.
- **Нет ключа** — `t()` возвращает сам ключ (никаких исключений); формы множественного числа
  без нужной категории уходят в обязательную `other`. Отсутствующий параметр `{name}` остаётся
  в тексте — потеря видна сразу. Код локали нормализуется (`ru_RU` → `ru-RU`); некорректный код
  локали или запись без `other` не бросают исключение — перевод вернёт сам ключ.
- **Подключайте плагин до `bot.start()`**: каталог валидируется при подключении, опечатки в
  записях печатаются предупреждением сразу, а не при первом запросе.

Что авто-перевод покрывает (в обоих режимах):

| Источник ответа                                              | Переводится | Примечание                                                                                         |
| ------------------------------------------------------------ | ----------- | -------------------------------------------------------------------------------------------------- |
| Команда, интент, событие `addEvent`                          | да          | `ctx.text` — ключ каталога или текст `defaultLocale`                                               |
| `action()` контроллера (включая `BaseBotController`)         | да          |                                                                                                    |
| Ответ middleware без `next()` и после отказа `beforeCommand` | да          | стадия `afterHandler` вызывается с `outcome: skipped`                                              |
| `welcome_text`, `help_text`, `empty_text`                    | да          | текст в `platformParams` должен совпадать с ключом каталога                                        |
| Простой вопрос формы (`addForm`/`startForm`)                 | да          | `prompt`, `cancelText`, `onExhaustedText` по ключу                                                 |
| Кнопки и карточки                                            | нет         | подписи — вручную `i18n.t(..., locale)`                                                            |
| Подстановки `{name}` и формы числа в авто-режиме             | нет         | у перевода нет `params`: `{name}` остаётся, форма — `other`; параметры — только `i18n.t()` вручную |
| Повторный вопрос формы с ошибкой или старым значением        | нет         | составной текст не совпадает с ключом                                                              |
| Подписи кнопок формы: варианты, «Пропустить», «Назад»        | нет         |                                                                                                    |
| `tts` голосовых платформ                                     | частично    | если обработчик не задал `tts`, озвучкой становится переведённый `ctx.text`                        |
| `bot.send`, `sendTo`, `broadcast`, исходящий `streaming`     | нет         | вне turn, переводите текст вручную                                                                 |
| Буфер `streaming(ctx)` в голосовом ответе                    | да          | текст становится `ctx.text` текущего запроса                                                       |
| `sendInInit` (служебные ack/ping)                            | нет         | это не пользовательский ответ                                                                      |

Локализация переводит готовые ответы. История и LLM добавляют к ним память о прошлых запросах.

### Рецепт 24: Поддержка с историей и LLM-агентом

История и LLM вынесены в `umbot/extPlugins` и включаются явно: импорт модуля не меняет поведение
`Bot`, каждый плагин подключается через `bot.use(...)`. Коннектор берёт контекст из истории, а
ответ записывается обычным плагином истории после обработки turn. Так модель видит предыдущие
сообщения, а приложение не собирает историю вручную.

```ts
import { Bot, BotPlatformError } from 'umbot';
import { TelegramAdapter } from 'umbot/plugins';
import { createLlmConnector, createMessageHistory } from 'umbot/extPlugins';
import type { ILlmProvider, ILlmTool } from 'umbot/extPlugins';

// Провайдер — тонкий адаптер к любому OpenAI-совместимому API.
const provider: ILlmProvider = {
    async complete(request) {
        const res = await fetch(process.env.LLM_URL!, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                authorization: `Bearer ${process.env.LLM_KEY}`,
            },
            // signal — общий дедлайн reply; без него отмена коннектора не остановит fetch.
            signal: request.signal,
            body: JSON.stringify({
                model: 'gpt-4o-mini',
                messages: request.messages,
                tools: request.tools,
                max_tokens: request.maxOutputTokens,
            }),
        });
        if (!res.ok) {
            // 4xx не повторяем: kind должен отражать причину, иначе коннектор
            // будет повторять bad_request/auth как временную ошибку.
            const kind =
                res.status === 429
                    ? 'rate_limit'
                    : res.status === 401
                      ? 'auth'
                      : res.status === 403
                        ? 'permission'
                        : res.status >= 500
                          ? 'server'
                          : 'bad_request';
            throw new BotPlatformError('LLM HTTP error', { kind });
        }
        const data = (await res.json()) as {
            text?: string;
            tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>;
        };
        return {
            text: data.text ?? '',
            // Без toolCalls модель не сможет вызвать orderTool.
            toolCalls: (data.tool_calls ?? []).map((call) => ({
                id: call.id,
                name: call.function.name,
                arguments: JSON.parse(call.function.arguments) as unknown,
            })),
        };
    },
};

const orderTool: ILlmTool = {
    name: 'order_status',
    description: 'Статус заказа по номеру',
    parameters: {
        type: 'object',
        properties: { orderId: { type: 'string' } },
        required: ['orderId'],
    },
    async execute(args, _ctx, { signal }) {
        const orderId = (args as { orderId?: string }).orderId ?? '';
        const res = await fetch(`${process.env.ORDERS_URL}/${orderId}`, { signal });
        return res.ok ? res.json() : { error: 'Заказ не найден' };
    },
};

const history = createMessageHistory({
    // store не задан: с DB-адаптером история ложится в MessageHistory, без него — в память.
    maxMessages: 100,
    awaitWrites: true, // serverless: запись успевает до заморозки
});
const llm = createLlmConnector({
    provider,
    history,
    system: 'Ты — ассистент поддержки. Уточняй номер заказа.',
    tools: [orderTool],
    timeoutMs: 25_000,
});

const bot = new Bot().use(new TelegramAdapter(process.env.TELEGRAM_TOKEN!));
bot.use(history.plugin).use(llm.plugin);

bot.addCommand('ask', ['спроси'], async (_, ctx) => {
    ctx.text = await llm.reply(ctx);
});

bot.addCommand('history', ['история'], async (_, ctx) => {
    const page = await history.list(ctx, { limit: 10 });
    ctx.text = page.messages.map((message) => `${message.role}: ${message.text}`).join('\n');
});
```

- Без `store` и DB-адаптера история пишется в память; с адаптером — в таблицу `MessageHistory`,
  создаваемую лениво.
- `LlmError(kind: 'timeout'|'rate_limit'|'budget'|...)` отдаёт категорию, нативная причина — в
  `cause`.
- Инструменты с побочными эффектами должны быть идемпотентны между ходами: коннектор устраняет
  дубли только внутри одного `reply`.
- Retrieval не встроен: найденные документы подмешивайте в `system` или сообщения контекста.
- Доступ и память: `preLlmGuard` и `toolsAllow` ограничивают вызовы модели и инструментов, а
  ключ разговора 3.2 (платформа + `userId` + `chatId` + `threadId`) разделяет историю и бюджет
  между чатами и арендаторами. Подробности и границы — в
  [LLM-коннектор, «Безопасность AI-бота»](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/llm#безопасность-ai-бота).

Подробности — [История сообщений](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/message-history)
и [LLM-коннектор](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/llm).

История обычно хранится в БД. Когда её структура меняется, приложению нужна миграция.

### Рецепт 25: Обновление схемы базы данных

В [рецепте 18](#рецепт-18-свои-таблицы-приложения) бот сохраняет комнаты в таблице `Rooms`.
Представим, что комнатам понадобились названия. Модель теперь должна читать и записывать
`title`, а в SQL-базе для него нужна колонка. Правки в модели меняют код приложения; чтобы
изменилась структура таблицы в базе, адаптеру нужно передать обновлённое описание.

Описания своих таблиц передавайте в `appConfig.dbTables`. Встроенные описания
`DB_TABLES_SCHEMA` приходят с пакетом umbot. При первом обращении к БД или явном `bot.connect()`
фреймворк подключает адаптер и вызывает `ensureSchema()` с обоими наборами. Какие изменения может
применить этот метод, зависит от базы и адаптера.

| Что изменилось                                             | FileAdapter, MongoAdapter                       | SQL-адаптер                                                                                      |
| ---------------------------------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Новая таблица — своя или встроенная после обновления umbot | файл или коллекция появляется при первой записи | таблица создаётся                                                                                |
| Новое поле модели                                          | ничего делать не нужно                          | колонка добавляется                                                                              |
| Новый индекс существующей таблицы                          | MongoDB создаёт индекс                          | зависит от адаптера: `umbot-ydb-adapter` добавит, `umbot-knex-adapter` — нет, создайте миграцией |
| Смена типа или ключа, переименование или удаление колонки  | схемы нет — не применимо                        | не применяется: нужна миграция                                                                   |
| Изменение данных (переименовать ключ в `userData`)         | нужен скрипт                                    | нужен скрипт                                                                                     |

SQL-адаптеры — внешние пакеты [umbot-knex-adapter](https://github.com/max36895/umbot-knex-adapter)
и [umbot-ydb-adapter](https://github.com/max36895/umbot-ydb-adapter). Что `ensureSchema()` обязан
делать, а что нет, описано в
[спецификации внешних адаптеров](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/external-db-adapter-spec).
[umbot-redis-adapter](https://github.com/max36895/umbot-redis-adapter) схемы не требует: таблицы
и поля появляются при первой записи, а изменившийся индекс он пересобирает в `ensureSchema`.

**Добавьте название комнаты.** Обновите `attributeLabels()` и `rules()` модели, чтобы она
принимала `title`. Затем добавьте то же поле в `fields` описания таблицы, чтобы адаптер мог
создать колонку. Задайте одинаковый предел длины через `max` в модели и `maxLength` в описании.

```ts
// src/models/RoomModel.ts
import { AppContext, type IModelRules, type IModelState, Model } from 'umbot';

interface IRoomState extends IModelState {
    roomId: string;
    ownerId: string;
    title: string | null; // новое поле
    data: string | null;
}

export class RoomModel extends Model<IRoomState> {
    constructor(appContext: AppContext) {
        super(appContext);
        this.state = { roomId: '', ownerId: '', title: null, data: null };
    }

    rules(): IModelRules[] {
        return [
            { name: ['roomId'], type: 'string', max: 32 },
            { name: ['ownerId'], type: 'string', max: 250 },
            { name: ['title'], type: 'string', max: 200 }, // новое поле
        ];
    }

    attributeLabels(): IRoomState {
        return { roomId: 'ID', ownerId: 'Владелец', title: 'Название', data: 'Данные' };
    }

    tableName(): string {
        return 'Rooms';
    }
}
```

```ts
// src/setup.ts — описание той же таблицы для адаптера
import type { IDbTableSchema } from 'umbot';

const ROOMS_TABLE: IDbTableSchema = {
    tableName: 'Rooms', // то же имя, что возвращает tableName() модели
    primaryKeyName: 'roomId',
    uniqueKeys: [],
    fields: {
        roomId: { type: 'string', maxLength: 32 },
        ownerId: { type: 'string', maxLength: 250 },
        title: { type: 'string', maxLength: 200 }, // новое поле
        data: { type: 'text' },
    },
    indexes: [['ownerId']],
};
```

После деплоя первый запрос вызовет `ensureSchema()`, и SQL-адаптер добавит колонку `title`. Если
поле добавить только в модель, на FileAdapter и MongoDB всё заработает, а на SQL-базе запись не
сохранится — причину адаптер напишет в лог. В описании есть только строковые типы (`string`,
`text`): число в такой колонке хранится строкой. Типизированные колонки задаются опциями
адаптера (например, `tables` у `umbot-ydb-adapter`) или миграцией.

**Подготовьте миграцию для существующих данных.** Если вместо добавления поля нужно
переименовать колонку, сменить её тип или преобразовать сохранённые значения, оформите это
разовым скриптом. Он создаёт бота через `createBot()` из
[рецепта 19](#рецепт-19-рассылка-по-расписанию), устанавливает соединение через `bot.connect()`
и закрывает его через `bot.close()`.

Для изменения структуры таблицы выполните команду базы через `model.query()`: его callback
получает клиент адаптера. См.
[произвольные запросы](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/dbAdapter#произвольные-запросы-через-_query).
Если структура уже подходит и надо изменить значения, используйте модель. В примере ниже
`where()` читает записи, `init()` загружает каждую в модель, а `update()` сохраняет результат.

```ts
// src/jobs/migrate.ts — разовый скрипт: userData.phone → userData.phones
import { UsersData } from 'umbot';
import { createBot } from '../setup';

async function main(): Promise<void> {
    const bot = createBot();
    try {
        if (!(await bot.connect())) {
            throw new Error('Нет подключения к БД');
        }
        const users = new UsersData(bot.getAppContext());
        const res = await users.where(); // все записи UsersData
        const rows = res.status && Array.isArray(res.data) ? res.data : [];
        let migrated = 0;
        for (const row of rows) {
            users.init(row); // data из JSON-строки становится объектом
            const data = users.data;
            // У обновлённой записи поля phone уже нет — повторный запуск ничего не меняет.
            if (typeof data !== 'object' || data === null || !('phone' in data)) {
                continue;
            }
            const { phone, ...rest } = data;
            users.data = { ...rest, phones: [phone] };
            if (await users.update()) {
                migrated++;
            }
        }
        console.log(`Обновлено записей: ${migrated}`);
    } finally {
        await bot.close(); // закрывает БД — без него открытый пул держал бы процесс
    }
}

main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
});
```

Запуск — как у задач из рецепта 19: `npm run build && node dist/jobs/migrate.js`, один раз при
деплое. Для большой базы выбирайте записи порциями на стороне БД.

**Подготовьте таблицы перед запуском.** Автоматическая подготовка обычно происходит при первом
запросе. Если у приложения нет прав создавать таблицы или одновременно стартует несколько
экземпляров, выполните эту работу отдельным шагом деплоя до приёма трафика. В таком скрипте
проверьте результат `ensureSchema()` напрямую: успешный `bot.connect()` подтверждает соединение,
а ошибки подготовки схемы фреймворк пишет в журнал.

```ts
// src/jobs/db-schema.ts — шаг деплоя: выполняется до запуска новой версии бота
import { DB_TABLES_SCHEMA } from 'umbot';
import { createBot } from '../setup';

async function main(): Promise<void> {
    const bot = createBot();
    try {
        const { database, appConfig } = bot.getAppContext();
        const adapter = database.adapter;
        if (!adapter?.ensureSchema) {
            throw new Error('В createBot() нужен адаптер с поддержкой ensureSchema()');
        }
        try {
            if (!(await adapter.connect())) {
                throw new Error('Не удалось подключиться к БД');
            }
            const tables = [...DB_TABLES_SCHEMA, ...appConfig.dbTables];
            if (!(await adapter.ensureSchema(tables))) {
                throw new Error('Адаптер не подготовил схему БД');
            }
        } finally {
            // Подключение открыл сам скрипт, поэтому он закрывает его напрямую.
            await adapter.destroy();
        }
    } finally {
        await bot.close();
    }
}

main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
});
```

```bash
npm pkg set scripts.db:schema="node dist/jobs/db-schema.js"
npm run build && npm run db:schema # затем перезапуск бота
```

Скрипту нужны права создавать и изменять таблицы. Если в приложении используется учётная запись
с доступом только на чтение и запись, отключите для неё автоматическую подготовку схемы. У
`umbot-knex-adapter` и `umbot-ydb-adapter` за это отвечает опция `ensureSchema: false`. Задавайте
её в `createBot()` через переменную окружения, чтобы на шаге деплоя можно было включить подготовку
под учётной записью с нужными правами.

**Обновили umbot.** Новые встроенные таблицы и колонки появляются в `DB_TABLES_SCHEMA` — адаптер
создаст их сам после обновления пакета. Смену ключа или типа у существующей таблицы адаптер не
применит: о таких изменениях читайте в CHANGELOG релиза (блок «Миграция»), SQL для своей базы — в
README адаптера. Пример — составной ключ `UsersData` из 3.1.4: SQL для PostgreSQL и MySQL
приведён в README `umbot-knex-adapter`. Таблица истории `MessageHistory` создаётся лениво при
первой записи; если схему в вашей базе создаёт миграция, её описание экспортируется как
`MESSAGE_HISTORY_TABLE`
([История сообщений](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/message-history)).

Сбой подготовки схемы бот не останавливает: ошибка пишется в `error.log`, а запросы к
отсутствующим таблицам завершаются ошибкой базы — данные пользователя не сохраняются. Поэтому
после деплоя проверяйте `error.log` или применяйте схему шагом деплоя.

#### Версии состояния и миграция при чтении

`ensureSchema()` меняет только структуру и только additive: переименовать поле в `userData`,
перенести значение или пересчитать ключ он не может и не должен. Для данных разговора заведите
явную версию состояния `stateVersion` и мигрируйте при чтении в middleware до бизнес-логики.
Миграция должна быть идемпотентной и идти цепочкой версий: повторный запрос или запуск не должен
портить уже обновлённые данные.

```ts
bot.use(async (ctx, next) => {
    const version = Number(ctx.userData.stateVersion ?? 1);
    if (version < 2) {
        // v1 -> v2: один телефон переехал в массив phones.
        const phone = ctx.userData.phone;
        if (typeof phone === 'string' && phone) {
            const phones: unknown[] = Array.isArray(ctx.userData.phones) ? ctx.userData.phones : [];
            if (!phones.includes(phone)) {
                phones.push(phone);
            }
            ctx.userData.phones = phones;
        }
        // null, а не delete: Алиса убирает поле из state только значением null.
        ctx.userData.phone = null;
        ctx.userData.stateVersion = 2;
    }
    // Следующая версия добавляется отдельным блоком `if (version < 3)`.
    await next();
});
```

Перед миграцией данных сделайте резервную копию затронутых таблиц (дамп БД или экспорт через
модель) и продумайте откат: остановить новые записи или новую версию, восстановить дамп, вернуть
предыдущий релиз. Additive-схема откату не мешает — лишние колонки старый код игнорирует
(проверьте это на своём адаптере). Миграцию данных выполняйте разовым скриптом с идемпотентным
повторным запуском, а не внутри `ensureSchema()`.

**Смена ключа разговора в 3.2.** В 3.2 у групп ключ стал парой `userId_chatId[_threadId]`, а
строковые id с `_` собираются в JSON-массив (см. блок «Миграция с 3.1.x» в CHANGELOG). Записи
под старым ключом для таких разговоров не читаются — диалог начнётся с чистого листа. Если
сбрасывать состояние нельзя, перенесите строки старого ключа на новый разовым скриптом по тем же
правилам, что и миграцию данных выше. Для личных диалогов с числовыми id и строками без `_`
ключ не изменился и миграция не нужна.

Схема — это данные. Дальше — управление диалогом на голых примитивах.

### Рецепт 26: Меню и форма без фабрик

`defineMenu`/`defineAction`/`addForm` — рекомендуемый путь: они инкапсулируют типовой сценарий.
`addForm` даёт `maxAttempts`, `escape`, `onExhausted`; `defineMenu`/`defineAction` — переходы,
кнопки и разбор payload. Этот рецепт — для тех, кто сознательно отказывается
от обёрток и хочет только публичные примитивы: `addCommand`, `addStep`, `buttons`, `userData`,
`thisIntentName`. Цена — прикладная логика шагов, проверок, возврата и отмены остаётся в коде
бота.

```ts
import { Bot } from 'umbot';
import { fullPlatforms } from 'umbot/plugins';

const bot = new Bot().use(fullPlatforms);

bot.addCommand('anketa', ['анкета'], (_, ctx) => {
    ctx.text = 'Как вас зовут?';
    ctx.buttons.addBtn('Отмена');
    ctx.thisIntentName = 'anketa_name';
});

bot.addStep('anketa_name', (ctx) => {
    if (ctx.userCommand === 'отмена') {
        // null завершает анкету: следующее сообщение ищет команду.
        ctx.thisIntentName = null;
        ctx.text = 'Анкета отменена';
        return;
    }
    const name = ctx.userCommand?.trim();
    if (!name) {
        ctx.text = 'Имя не может быть пустым. Как вас зовут?';
        // Шаг не меняется — вопрос повторяется.
        return;
    }
    ctx.userData.anketaName = name;
    ctx.text = 'Сколько вам лет?';
    ctx.buttons.addBtn('Отмена');
    ctx.thisIntentName = 'anketa_age';
});

bot.addStep('anketa_age', (ctx) => {
    if (ctx.userCommand === 'отмена') {
        ctx.thisIntentName = null;
        ctx.text = 'Анкета отменена';
        return;
    }
    const age = Number(ctx.userCommand);
    if (!Number.isInteger(age) || age < 1 || age > 120) {
        ctx.text = 'Введите целое число от 1 до 120.';
        return; // неверный ответ оставляет на шаге
    }
    ctx.userData.anketaAge = age;
    ctx.text = `Готово: ${String(ctx.userData.anketaName)}, ${age} лет`;
    ctx.thisIntentName = null;
});
```

Что важно помнить:

- `thisIntentName` и `userData` сохраняет ядро; копировать механику хранения не нужно.
- Любое сообщение в шаге приходит в обработчик шага. Если в чате остались кнопки другого меню,
  проверяйте `userCommand`/payload сами — иначе «Детали» из старого меню попадёт в форму.
- Для двух пользователей одновременно ничего делать не нужно: состояние разговора у каждого своё.
- После рестарта шаг продолжится, если подключено хранилище (`isLocalStorage`/БД).
- Отмена, возврат на предыдущий шаг и лимит попыток — ваша логика; у `addForm` это из коробки.

Ручные шаги дают гибкость. Дальше — адресация состояния в теме Telegram.

### Рецепт 27: Подписка на чат-тему (Telegram-форум)

«Подписка на тему» — прикладное понятие: платформа не присылает отдельного события. Храните флаг
в `userData`, а состояние привяжите к теме через `conversationKey` — тогда у каждого треда
форума будет своё состояние, а не общее с личными сообщениями.

```ts
import { Bot } from 'umbot';
import { FileAdapter, fullPlatforms } from 'umbot/plugins';

const bot = new Bot().use(fullPlatforms);
bot.use(new FileAdapter());
bot.setAppConfig({
    json: './data', // каталог файловой БД
    // Состояние темы, а не отдельного пользователя: у всех участников темы один userData.
    conversationKey: (ctx) => `${String(ctx.chatId)}_${String(ctx.threadId ?? 0)}`,
});

bot.addCommand('subscribe', ['подписаться'], (_, ctx) => {
    ctx.userData.topicSubscribed = true;
    ctx.text = 'Подписка на тему включена';
});

bot.addCommand('unsubscribe', ['отписаться'], (_, ctx) => {
    ctx.userData.topicSubscribed = false;
    ctx.text = 'Подписка на тему выключена';
});

// Обработчик темы: срабатывает на сообщения любого участника этой темы.
bot.addEvent('message', (ctx) => {
    if (!ctx.userData.topicSubscribed) {
        // false передаёт запрос обычным командам и шагам.
        return false;
    }
    // Команда отписки должна дойти до своего обработчика, иначе тема не выключится.
    if (ctx.userCommand === 'отписаться') {
        return false;
    }
    ctx.text = `Сообщение в теме: ${ctx.userCommand}`;
});
```

Проактивная отправка в тему:

```ts
await bot.sendTo(
    { platform: 'telegram', chatId: '-1001234567890', threadId: 10 },
    'Новое объявление в теме',
);
```

Ограничения:

- `threadId` заполняют входящие события только Telegram; VK/MAX/Viber темы не поддерживают и
  поле игнорируют. Для них нужен свой адаптер или другая модель адресации.
- `conversationKey` делает общим **всё** состояние темы, включая `userData` команд. Если в одном
  боте нужны и подписка темы, и персональные поля пользователя, храните подписку в своей
  модели/таблице, а не в общем `userData` темы.
- `subscribed`/`unsubscribed` в `addEvent` — это подписка пользователя на бота (Viber), а не тема.

Тема — один разговор. Когда несколько операторов меняют одну запись, нужна атомарность.

### Рецепт 28: Заявка с TTL и конкурентным подтверждением

Два оператора могут нажать «Одобрить» одновременно. Dedup ядра спасает только от **точной**
повторной доставки (`update_id`), а не от двух разных нажатий: нужна атомарная операция в
хранилище. Иначе обе заявки прочитают `pending`, обе запишут `approved`, и оператор увидит
успех, хотя второй уже обработал запрос.

```ts
import type { Bot, BotController } from 'umbot';

declare const bot: Bot;
// Ваша модель с query(cb) (см. «Свои таблицы приложения»); здесь — минимальный тип для примера.
declare const requests: {
    query<T>(
        callback: (
            client: unknown,
            db: {
                collection: (name: string) => {
                    findOneAndUpdate: (
                        filter: object,
                        update: object,
                        options: object,
                    ) => Promise<T | null>;
                };
            },
        ) => Promise<T | null>,
    ): Promise<T | null>;
};

const OPERATORS = new Set(['42', '43']); // allowlist операторов
const approve = bot.defineAction<{ requestId: string }>('approve');

// Вызывается из обработчика, который показывает карточку заявки.
function addApproveButtons(ctx: BotController, pendingRequests: readonly { id: string }[]): void {
    for (const request of pendingRequests) {
        approve.addBtn(ctx.buttons, `Одобрить ${request.id}`, { requestId: request.id });
    }
}

approve.handle(async ({ requestId }, ctx) => {
    if (!OPERATORS.has(String(ctx.userId))) {
        ctx.text = 'Недостаточно прав';
        return;
    }
    // Одна атомарная операция: pending + не истекла → approved.
    // Для MongoAdapter — model.query; для SQL — UPDATE ... WHERE status='pending'.
    const updated = await requests.query((client, db) =>
        db.collection('requests').findOneAndUpdate(
            {
                _id: requestId,
                status: 'pending',
                expiresAt: { $gt: new Date() },
            },
            { $set: { status: 'approved', operatorId: String(ctx.userId) } },
            { returnDocument: 'after' },
        ),
    );
    if (!updated) {
        ctx.text = 'Заявка уже обработана или срок истёк';
        return;
    }
    if (ctx.messageRef) {
        await bot.editMessage(ctx.messageRef, 'Заявка одобрена');
    }
    ctx.text = 'Готово';
});
```

Почему так:

- TTL — поле `expiresAt` в записи; проверка входит в тот же атомарный фильтр. Отдельная проверка
  «прочитать → сравнить → записать» оставляет окно гонки.
- Dedup ядра убирает повтор той же доставки; два разных нажатия — это две разные доставки.
- `turnConcurrency: { mode: 'serial' }` сериализует запросы **одного разговора** в одном процессе
  и не заменяет транзакцию: операторы в разных чатах/репликах идут параллельно. `conversationKey`
  для бизнес-ключа (номер заявки) объединит `userData` операторов — не используйте его для этого.
- Для одного процесса без БД можно взять mutex по `requestId`, но при нескольких репликах всё
  равно нужна общая атомарная операция (compare-and-set/транзакция).

Атомарность — про данные. Последний рецепт — про транспорт, который вообще не похож на чат.

### Рецепт 29: Внешний content-протокол (Discord/Slack-like)

Протокол, где HTTP-ответ — это само сообщение, а подпись считается по сырым байтам, реализуется
через `handleIngress` и `getContent`; ядро не нужно патчить. Адаптер сам распознаёт запрос,
проверяет подпись и отвечает на служебные события, а ядро передаёт ему разбор и готовый ответ.

```ts
import { BasePlatformAdapter } from 'umbot/plugins';
import type { BotController, IIngressRequest, IIngressResult } from 'umbot';

// Функции протокола: проверка подписи и ответ на challenge. В приложении — реальные реализации.
declare function verifyEd25519(body: Buffer, headers: Record<string, unknown>): boolean;
declare function challengeFrom(url: string): string;

// Минимальные поля интеракции; в реальном адаптере — полный тип протокола.
interface IDiscordInteraction {
    id: string;
    type: number;
    data?: { name?: string };
    member?: { user?: { id?: string } };
    user?: { id?: string };
}

class DiscordLikeAdapter extends BasePlatformAdapter<IDiscordInteraction> {
    platformName = 'discord-like';
    isVoice = false;

    handleIngress(request: IIngressRequest): IIngressResult | null {
        if (!request.headers['x-signature-ed25519']) {
            return null; // не наш протокол — пусть решает другой адаптер
        }
        if (!verifyEd25519(request.rawBodyBuffer, request.headers)) {
            return { ack: { statusCode: 401 } }; // распознали, подпись неверна
        }
        if (request.method === 'GET') {
            return { ack: { statusCode: 200, body: challengeFrom(request.url) } };
        }
        let query: IDiscordInteraction;
        try {
            query = JSON.parse(request.rawBody) as IDiscordInteraction;
        } catch {
            // Подпись верна, но тело не разбирается — 400, повтор не поможет.
            return { ack: { statusCode: 400 } };
        }
        // type 1 — проверка endpoint (PING): отвечаем до setQueryData, иначе ядро
        // вернёт 400 и Discord не зарегистрирует адрес.
        if (query.type === 1) {
            return { ack: { statusCode: 200, body: { type: 1 } } };
        }
        // Неизвестные события подтверждаем 200 без обработки: 400 заставит
        // платформу повторять доставку и считать адрес сломанным.
        if (query.type !== 2 && query.type !== 3) {
            return { ack: { statusCode: 200 } };
        }
        return { query };
    }

    isPlatformOnQuery(query: IDiscordInteraction): boolean {
        return typeof query?.id === 'string' && typeof query?.type === 'number';
    }

    getDeliveryId(query: IDiscordInteraction): string | null {
        return query.id;
    }

    setQueryData(query: IDiscordInteraction, ctx: BotController): boolean {
        // type 2 — slash-команда; type 3 — кнопка. Остальные типы уже
        // подтверждены в handleIngress и сюда не доходят.
        if (query.type !== 2 && query.type !== 3) {
            return false;
        }
        ctx.userId = String(query.member?.user?.id ?? query.user?.id ?? '');
        ctx.userCommand = String(query.data?.name ?? '');
        return true;
    }

    async getContent(): Promise<object> {
        // Ответ этого запроса: type 4 — сообщение, type 5 — отложенный ответ.
        return { type: 4, data: { content: 'Ответ из Discord' } };
    }

    getAckDeadline(): number {
        return 3000; // протокольный дедлайн
    }
}
```

- **Проверка endpoint (PING).** Discord присылает `type: 1` до включения адреса в работу. Ответьте
  на него `200` с телом `{ "type": 1 }` прямо в `handleIngress`; `setQueryData` для PING
  возвращать `false` нельзя — ядро ответит `400`.
- **Dedup.** `getDeliveryId` возвращает стабильный ID интеракции; ядро сохраняет ответ и отдаёт
  его повтору. Если ответ невоспроизводим (одноразовый токен, поток), верните `null` — повтор
  выполнит handler заново, идемпотентность обеспечивает приложение.
- **Отложенный ответ.** `setQueryData` может выставить
  `ctx.platformOptions.ackEarly = { when: 'now', statusCode: 200, body: { type: 5 } }`.
  Это работает через `webhookHandle` (контейнер): первый ответ — `type: 5`, дальше адаптер сам
  делает `PATCH .../messages/@original`. В serverless после возврата ответа процесс может быть
  заморожен — для deferred нужен внешний queue/outbox или контейнер.
- **Подпись.** Проверяйте её в `handleIngress` по `rawBodyBuffer`; `isCorrectQuery` на
  ingress-пути ядро не вызывает. `webhookEvent` без `options` тоже пробует ingress, но если
  адаптер не распознал запрос без HTTP-метаданных, вызов завершается `500` — передавайте
  `{ method, url }`.

### Рецепт 30: Retention и удаление данных

Срок хранения и удаление персональных данных — не одна настройка, а несколько мест: история
сообщений, `userData` и свои таблицы. umbot даёт для них механизмы, но политику хранения и
правовое соответствие (152-ФЗ, GDPR и требования вашей юрисдикции) обеспечивает приложение:
фреймворк не сертифицирован как средство защиты персональных данных и не удаляет их сам, кроме
явно включённых TTL-политик.

**История сообщений.** Задайте `maxMessages` и `maxAgeMs` при создании истории; очистка
запускается раз в `trimEvery` записей, а чтение дополнительно фильтрует старые записи
([История сообщений, «Приватность»](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/message-history#приватность)).

```ts
import { Bot } from 'umbot';
import { createMessageHistory } from 'umbot/extPlugins';

const bot = new Bot();
const history = createMessageHistory({
    maxMessages: 50,
    maxAgeMs: 30 * 24 * 60 * 60 * 1000,
});
bot.use(history.plugin);

bot.addCommand('forget', ['забудь'], async (_, ctx) => {
    // Запрашивает очистку текущего разговора; remove(ctx, id) удаляет одну запись.
    await history.clear(ctx);
    ctx.text = 'Запрос на очистку истории принят.';
});
```

`clear` выполняет очистку по возможности: отсутствие `store.clear`, ошибка или таймаут
хранилища не приводят к отклонению промиса. `list` и `latest` тоже могут вернуть пустой
результат при сбое. Перед подтверждением удаления пользователю проверьте результат
непосредственно в хранилище; после очистки плагин может записать ответ на команду.

Для удаления всех разговоров пользователя помните: таблица `MessageHistory` хранит `platform` и
`scopeId`, а не `userId`. Ведите свой индекс `userId -> conversationKey` или свой store и
очищайте по известным областям; в группе у каждого участника своя область.

**Свои таблицы и TTL.** Для таблиц с ограниченным сроком жизни опишите `ttl` в `IDbTableSchema`:
MongoDB создаст TTL-индекс, FileAdapter удаляет просроченные строки при обращении; SQL-адаптер
использует описание по-своему (проверьте README адаптера). TTL работает по полю-времени в каждой
записи.

```ts
import type { IDbTableSchema } from 'umbot';

const AUDIT_TABLE: IDbTableSchema = {
    tableName: 'AuditEvents',
    primaryKeyName: 'id',
    uniqueKeys: [],
    fields: {
        id: { type: 'string', maxLength: 64 },
        payload: { type: 'text' },
        expiresAt: { type: 'string' }, // ISO-строка или epoch-мс, см. описание ttl
    },
    indexes: [['expiresAt']],
    // seconds: 0 — поле хранит момент удаления, а не createdAt.
    ttl: { field: 'expiresAt', seconds: 0 },
};
```

**Удаление по пользователю.** Для текущего разговора можно запросить удаление истории и записи `UsersData`:

```ts
import { UsersData, type BotController } from 'umbot';
import type { IMessageHistory } from 'umbot/extPlugins';

async function eraseCurrentConversation(
    history: IMessageHistory,
    ctx: BotController,
): Promise<void> {
    const scope = history.scope(ctx); // platform + conversationKey
    await history.clear(ctx);
    const users = new UsersData(ctx.appContext);
    // userId в UsersData — ключ разговора (в группе userId_chatId); платформа — часть ключа.
    if (await users.whereOne({ userId: scope.conversationKey, platform: scope.platform })) {
        await users.remove();
    }
}
```

Этот пример показывает вызовы удаления, а не проверяет их успех. Проверьте фактический
результат в хранилищах; учтите последующее сохранение состояния и запись истории текущего хода.

Для всех чатов пользователя удаляются записи `UsersData` по известным ключам разговоров, история
через ваш индекс `userId -> conversationKey`/store и ваши таблицы по `userId`. Кэши токенов медиа
(`ImageTokens`, `SoundTokens`, `DocumentTokens`) персональных данных обычно не содержат, но их
тоже можно чистить.

Граница: TTL и `clear` — инструменты, а не гарантия соответствия закону. Экспорт по запросу,
журнал согласий, сроки и удаление в резервных копиях, а также проверка, что данные не остались в
логах и сторонних сервисах, остаются на стороне приложения.

## Куда смотреть дальше

Рецепты показывают рабочие связки, но не заменяют справочник. Точные сигнатуры и все опции —
в [справочнике API](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/api-reference). Устройство
ядра, порядок диспетчера и хранение состояния — в
[GUIDE](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/GUIDE). Свой адаптер платформы —
в [руководстве по адаптеру](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/platformAdapter),
проверки и `BotTest` — в [тестировании](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/testing).
Если рецепт не совпал с задачей, начните с [FAQ](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/FAQ):
возможно, вопрос уже разобран.
