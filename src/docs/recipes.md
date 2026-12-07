# Рецепты umbot: готовые решения типовых задач

Короткие законченные примеры для частых задач: эхо-навык, регистрация, игра со счётом, карточка товара, пагинация,
HTTP-запрос с тайм-аутом, авторизация Алисы, кнопки с payload, логгер, NLU- и i18n-плагины, inline-режим Telegram,
свои таблицы в БД, рассылка по расписанию, меню из экранов.

Во всех рецептах `bot` — экземпляр `Bot`, созданный и настроенный как в
[минимальном примере](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/GUIDE#минимальный-рабочий-пример); импорты показаны там, где рецепт
использует что-то сверх `Bot` и `BotController`. Объяснение понятий — в [руководстве](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/GUIDE),
полные сигнатуры — в [справочнике API](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/api-reference).

## Рецепты

### Рецепт 1: Простой echo-навык

```ts
import { Bot, WELCOME_INTENT_NAME, FALLBACK_COMMAND } from 'umbot';
import { fullPlatforms } from 'umbot/plugins';

const bot = new Bot()
    .use(fullPlatforms)
    .setAppConfig({ isLocalStorage: true })
    .setAppMode('strict_prod');

bot.addCommand(WELCOME_INTENT_NAME, ['привет'], (_, bc) => {
    bc.text = 'Привет! Я повторяю за вами.';
    bc.buttons.addBtn('Помощь');
});

bot.addCommand(FALLBACK_COMMAND, [], (userCommand, bc) => {
    bc.text = `Вы сказали: ${userCommand}`;
});

bot.start('0.0.0.0', 3000);
```

### Рецепт 2: Многошаговая регистрация

```ts
import { Bot, BotController, IUserData } from 'umbot';

interface RegData extends IUserData {
    name?: string;
    age?: number;
}

// Команда-триггер — userData здесь не используем, типизировать не обязательно
bot.addCommand('register', ['регистрация'], (_, bc) => {
    bc.text = 'Введите имя:';
    bc.thisIntentName = 'reg_name';
});

// Шаг — типизируем через generic-параметр
bot.addStep('reg_name', (bc: BotController<RegData>) => {
    bc.userData.name = bc.originalUserCommand ?? '';
    bc.text = `Привет, ${bc.userData.name}! Возраст?`;
    bc.thisIntentName = 'reg_age';
});

bot.addStep('reg_age', (bc: BotController<RegData>) => {
    const age = parseInt(bc.userCommand || '', 10);
    if (isNaN(age) || age < 1 || age > 120) {
        bc.text = 'Не похоже на возраст. Число 1–120:';
        bc.thisIntentName = 'reg_age';
        return;
    }
    bc.userData.age = age;
    bc.text = `Готово! Вам ${age} лет.`;
    bc.thisIntentName = null;
});
```

### Рецепт 3: Игра с прогрессом

```ts
import { BotController, IUserData } from 'umbot';

interface GameData extends IUserData {
    score: number;
    level: number;
    lastPlayed?: string;
}

// Аннотация bc — TypeScript знает про поля userData
bot.addCommand('play', ['играть'], (_, bc: BotController<GameData>) => {
    bc.userData.score ??= 0;
    bc.userData.level ??= 1;
    bc.userData.score += 10;
    if (bc.userData.score % 100 === 0) bc.userData.level += 1;
    bc.userData.lastPlayed = new Date().toISOString();
    bc.text = `+10 очков! Всего: ${bc.userData.score}, уровень: ${bc.userData.level}`;
    bc.buttons.addBtn('Ещё раз');
});
```

### Рецепт 4: Карточка товара с кнопкой

```ts
bot.addCommand('show_product', ['покажи товар'], (_, bc) => {
    if (!bc.isScreen) {
        bc.text = 'Этот раздел требует экран. Откройте навык на устройстве с экраном.';
        return;
    }
    bc.text = '';
    bc.tts = 'Посмотрите этот товар';
    bc.card
        .addOneImage('https://shop.example.com/img/1.jpg', 'iPhone 15', '99 990 ₽')
        .addButton({ title: 'Купить', payload: { action: 'buy', id: 1 } });
});
```

### Рецепт 5: Звуки победы

```ts
import { SoundConstants } from 'umbot';

bot.addCommand('win', ['победа', 'выиграл'], (_, bc) => {
    bc.text = 'Вы выиграли!';
    // Стандартный звук победы (только Алиса/Маруся)
    bc.tts = `${SoundConstants.S_EFFECT_HAMSTER}Ура!${SoundConstants.S_EFFECT_END} Поздравляю! ${SoundConstants.S_AUDIO_GAME_WIN} Вы великолепны!`;
});
```

### Рецепт 6: Пагинация

```ts
import { Navigation, BotController, IUserData } from 'umbot';

interface ListData extends IUserData {
    page?: number;
}

const items = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'];
const nav = new Navigation<string>(3); // 3 элемента на странице

bot.addCommand(
    'list',
    ['список', 'дальше', 'назад'],
    (userCommand, bc: BotController<ListData>) => {
        bc.userData.page ??= 0;
        nav.thisPage = bc.userData.page;

        const page = nav.getPageElements(items, userCommand || '');
        bc.userData.page = nav.thisPage;

        bc.text = page.map((s, i) => `${i + 1}. ${s}`).join('\n');
        for (const cap of nav.getPageNav()) {
            bc.buttons.addBtn(cap);
        }
        const info = nav.getPageInfo();
        if (info) bc.buttons.addBtn(info);
    },
);

// Выбор элемента по имени — отдельная команда (сработает, если пользователь сказал имя, а не "дальше")
bot.addCommand('select_item', items, (userCommand, bc: BotController<ListData>) => {
    nav.thisPage = bc.userData.page ?? 0;
    const selected = nav.selectedElement(items, userCommand || '', []);
    if (selected) {
        bc.text = `Вы выбрали: ${selected}`;
    } else {
        bc.text = 'Не нашёл такого элемента на текущей странице.';
    }
});
```

### Рецепт 7: HTTP-запрос к внешнему API

Для HTTP-запросов используйте стандартный `fetch` (доступен в Node.js 20.19+). Обязательно ставьте тайм-аут через
`AbortController` — иначе внешний API может зависнуть и съесть весь лимит времени ответа.

```ts
bot.addCommand('weather', ['погода'], async (_, bc) => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3000);
    try {
        const url = 'https://api.weather.example.com/current?city=moscow';
        const res = await fetch(url, { signal: controller.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as { temp: number; condition: string };
        bc.text = `Сейчас ${data.temp}°C, ${data.condition}`;
    } catch (e) {
        bc.text = 'Не удалось узнать погоду. Попробуйте позже.';
    } finally {
        clearTimeout(timeout);
    }
});
```

То же через встроенный `Request`: тайм-аут (2 секунды по умолчанию) уже стоит, исключений нет — результат проверяется по
`status`, а в тестах запрос подменяется моком `appContext.httpClient` (пример — в
[Кастомизации HTTP-слоя](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/http-client#пример-мок-в-тестах)):

```ts
import { Request } from 'umbot';

bot.addCommand('weather', ['погода'], async (_, bc) => {
    const request = new Request(bc.appContext);
    request.get = { city: 'moscow' };
    const res = await request.send<{ temp: number; condition: string }>(
        'https://api.weather.example.com/current',
    );
    bc.text =
        res.status && res.data
            ? `Сейчас ${res.data.temp}°C, ${res.data.condition}`
            : 'Не удалось узнать погоду. Попробуйте позже.';
});
```

Поля `Request` (тело, заголовки, метод, загрузка файла) — в
[справочнике API](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/api-reference#request).

### Рецепт 8: Авторизация Алисы (полный flow)

Авторизация — это особый случай: фреймворк сам выставляет `controller.userEvents.auth.status` и `controller.userToken`,
поэтому логику удобнее держать в контроллере (через `action`), а не в `addCommand`. Но триггер «пользователь сказал
"авторизоваться"» можно оформить командой.

```ts
// Триггер — пользователь инициировал авторизацию
bot.addCommand('auth', ['авторизоваться', 'войти'], (_, bc) => {
    bc.isAuth = true; // фреймворк отправит start_account_linking
    bc.text = 'Перенаправляю на авторизацию...';
});

// Контроллер обрабатывает события авторизации (они приходят автоматически)
bot.initBotController(
    class extends BotController {
        action(intentName: string | null, isCommand?: boolean, isStep?: boolean): void {
            if (isCommand || isStep) return;

            // Событие: Алиса прислала account_linking_complete_event
            // В ЭТОМ запросе userEvents.auth.status === true, но userToken ещё null!
            if (this.userEvents?.auth?.status === true) {
                this.userData.authCompleted = true;
                this.text = 'Авторизация завершена! Теперь вам доступны все функции.';
                return;
            }

            // В последующих регулярных запросах userToken уже заполнен
            if (this.userToken) {
                // Делаем авторизованные запросы к вашему API:
                // const res = await fetch('https://api.example.com/me', {
                //     headers: { Authorization: `Bearer ${this.userToken}` },
                // });
            }
        }
    },
);
```

> **Важно:** между шагом 2 (получение `account_linking_complete_event`) и шагом 3 (`userToken` заполнен) может быть
> задержка — следующий запрос от Алисы. Не рассчитывайте, что `userToken` доступен сразу в том же запросе.

### Рецепт 9: Кнопка с payload — кроссплатформенный паттерн

Когда пользователь нажимает кнопку с payload, фреймворк прокидывает payload в `controller.payload`. Обрабатывать нажатие
удобнее в контроллере через `action()` (а не отдельной командой) — потому что проверка `payload` должна идти **до**
проверки `intentName`, иначе возможны коллизии.

```ts
// Кнопка с payload (объектом — рекомендуется)
bot.addCommand('show_product', ['покажи товар'], (_, bc) => {
    bc.card
        .addOneImage('https://shop.example.com/1.jpg', 'Товар 1', '99 ₽')
        .addButton({ title: 'Купить', payload: { action: 'buy', id: 1 } });
});

// Контроллер обрабатывает нажатия кнопок
bot.initBotController(
    class extends BotController {
        action(intentName: string | null, isCommand?: boolean, isStep?: boolean): void {
            // Сначала проверяем payload — иначе коллизия: если кнопка "Купить"
            // совпадёт со слотом команды 'купить', сработает команда, isCommand=true,
            // и мы выйдем по раннему возврату, не дойдя до payload.
            const data = this.payload as Record<string, unknown> | null;
            if (data?.action === 'buy') {
                this.text = `Покупка товара #${data.id} инициирована.`;
                this.buttons.addBtn('Помощь');
                return;
            }

            // Если сработала команда/шаг — они уже всё сделали, выходим.
            if (isCommand || isStep) return;

            // Обычная обработка по intentName (welcome, help, ...)
            this.buttons.addBtn('Помощь');
        }
    },
);
```

> **Совет:** проверяйте payload **до** intentName, иначе возможны коллизии. Например, если кнопка называется "Играть",
> её нажатие установит `userCommand='играть'`, и сработает интент `play`, а не ваш обработчик кнопки.
>
> Нажатие кнопки проще обработать через `bot.addAction('buy', cb)`, а кнопку с данными — через
> `bot.defineAction<{ id: number }>('buy')`: обработчик получит `{ id }` уже разобранным. Payload `'buy'`,
> `{"action":"buy"}` или `{"command":"buy"}` адаптер превращает в имя действия (см. [справочник API](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/api-reference#действия-кнопок-addaction)).

### Рецепт 10: Средство безопасности — rate limiter

```ts
import { Bot } from 'umbot';
import { fullPlatforms, MongoAdapter } from 'umbot/plugins';
import { rateLimiter } from 'umbot/middleware';

new Bot()
    .use(fullPlatforms)
    .use(new MongoAdapter({ host: 'mongodb://...', database: 'umbot' }))
    .use(rateLimiter()) // глобально
    .use('telegram', rateLimiter(50, 120_000)) // для TG — отдельный лимит
    .start('0.0.0.0', 3000);
```

### Рецепт 11: Express + umbot

```ts
import express from 'express';
import { Bot } from 'umbot';
import { fullPlatforms } from 'umbot/plugins';

const bot = new Bot();
bot.use(fullPlatforms);
bot.setAppConfig({ isLocalStorage: true });
bot.initBotController(MyController);

const app = express();
// ⚠️ НЕ подключайте express.json(): webhookHandle сам читает тело запроса
app.post('/webhook', (req, res) => bot.webhookHandle(req, res));
app.get('/health', (req, res) => res.json({ status: 'ok', ts: Date.now() }));
app.listen(3000, () => console.log('Server started on :3000'));
```

### Рецепт 12: Preload медиа при старте

```ts
import { Bot } from 'umbot';
import { fullPlatforms, T_ALISA } from 'umbot/plugins';
import { Preload } from 'umbot/preload';

const bot = new Bot();
bot.use(fullPlatforms);
bot.setAppConfig({ isLocalStorage: true });
bot.initBotController(MyController);

const preload = new Preload(bot.getAppContext());
await Promise.all([
    ...preload.loadImages(['./media/img1.jpg', './media/img2.png'], [T_ALISA], {
        alisaSkillId: 'ваш-skill-id',
    }),
    ...preload.loadSounds(['./media/win.mp3', './media/lose.mp3'], [T_ALISA], {
        alisaSkillId: 'ваш-skill-id',
    }),
]);

bot.start('0.0.0.0', 3000);
```

### Рецепт 13: Кастомный логгер (Winston/Pino)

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
    metric: (name, value, labels) => logger.info({ metric: name, value, labels }),
    maskSecrets: true,
});
```

### Рецепт 14: Несколько middleware с общей логикой

```ts
import { BotController, MiddlewareNext } from 'umbot';
import { T_ALISA, T_TELEGRAM } from 'umbot/plugins';

// Фабрика: одна логика, разные метки
const logMiddleware = (label: string) => async (ctx: BotController, next: MiddlewareNext) => {
    ctx.appContext.log(`[${label}] → ${ctx.userCommand}`);
    await next();
    // Здесь ответ ещё НЕ сформирован: обработчик запустится после всей цепочки middleware
    ctx.appContext.log(`[${label}] ←`);
};

bot.use(logMiddleware('global'));
bot.use(T_ALISA, logMiddleware('alisa'));
bot.use(T_TELEGRAM, logMiddleware('telegram'));
```

Порядок вывода: `[global] →` → `[global] ←` → `[alisa] →` → `[alisa] ←` — глобальная цепочка завершается целиком до
начала платформенной. Текст ответа логируйте в `responseCb` у `bot.start()` — только там он уже готов.

### Рецепт 15: Свой NLU-плагин

```ts
// plugins/MyNluPlugin.ts
import { AppContext, Bot, INlu } from 'umbot';

export class MyNluPlugin {
    init(appContext: AppContext, bot: Bot): void {
        appContext.plugins.nlu = (
            text: string,
            platformNlu: INlu,
            platform: string,
            request: unknown,
        ): INlu => {
            return {
                ...platformNlu,
                intents: {
                    ...platformNlu.intents,
                    custom: { slots: [] },
                },
            } as INlu;
        };
    }

    // Обязательная часть контракта IPlugin: вызывается при bot.clearUse() / bot.close()
    destroy(): void {}
}

// Использование
bot.use(new MyNluPlugin());
```

### Рецепт 16: i18n-плагин

Слот i18n типизирован как `(key: string, ...params: unknown[]) => string`, но на практике фреймворк вызывает его с
**единственным аргументом** — текущим `controller.text` в роли `key` — и ожидает получить переведённую строку.
Перевод применяет конвейер ответа бота (`Bot.#getPlatformContent`) после отработки команды и до `getContent()`.
Это работает для **любого** контроллера: и для `BaseBotController`, и для наследника `BotController` — вызывать
плагин в своём коде не нужно. Функция или объект с методом `getData(key)` — оба варианта поддерживаются.

Слот не получает контекст запроса, поэтому локаль на каждый запрос через него не вычислить. Каталоги, формы
множественного числа, fallback локалей и перевод по локали запроса (`getLocale`) в готовом виде даёт плагин
`createI18n` — [рецепт 23](#рецепт-23-локализация-на-несколько-языков-плагин-createi18n);
сырой слот ниже показывает механику вызова.

```ts
// plugins/I18nPlugin.ts
import { AppContext, Bot, createPlugin } from 'umbot';

const translations: Record<string, Record<string, string>> = {
    ru: { hello: 'Привет!', bye: 'Пока!' },
    en: { hello: 'Hello!', bye: 'Bye!' },
};

// Слот не получает контекст запроса: здесь язык зафиксирован константой.
// Локаль на каждый запрос — getLocale в createI18n (рецепт 23) или свой
// afterHandler-хук, где доступен контроллер.
const lang = 'ru';

export const i18nPlugin = createPlugin((appContext: AppContext, bot: Bot): void => {
    appContext.plugins.i18n = (text: string): string => {
        return translations[lang]?.[text] ?? text;
    };
});

// В контроллере ничего делать не нужно: конвейер ответа бота прогоняет
// this.text через плагин перед отправкой ответа:
//   this.text = 'hello'  →  пользователю уйдёт «Привет!»
```

### Рецепт 17: Telegram inline mode

Inline-запрос Telegram приходит универсальным событием `inline`. Ответьте на него готовым методом
`answerInlineQuery()` (не через `call()` — он шлёт сообщения, а не результаты inline-поиска):

```ts
import { TelegramRequest } from 'umbot/plugins';

bot.addEvent('inline', async (ctx) => {
    // Событие 'inline' приходит только с inline_query в запросе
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
    ctx.skipAutoReply = true; // ответ уже отправлен
});
```

### Рецепт 18: Свои таблицы приложения

Своя модель наследуется от `Model` (пример — в [справочнике API](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/api-reference#model)),
а её таблицу описывает `IDbTableSchema`. Передайте описание в `appConfig.dbTables`: после подключения к БД ядро
отдаст его в `ensureSchema()` адаптера вместе со встроенными таблицами — SQL-адаптер создаст таблицу и индексы,
MongoDB — индексы. Отдельный middleware или ручной `connect()` для этого не нужен.

```ts
import { IDbTableSchema } from 'umbot';

const ROOMS_TABLE: IDbTableSchema = {
    tableName: 'Rooms', // то же имя, что возвращает tableName() модели
    primaryKeyName: 'roomId',
    uniqueKeys: [],
    fields: {
        roomId: { type: 'string', maxLength: 32 },
        ownerId: { type: 'string', maxLength: 250 },
        data: { type: 'text' },
    },
    indexes: [['ownerId']], // поля, по которым модель ищет записи (where/whereOne)
};

bot.setAppConfig({ dbTables: [ROOMS_TABLE] });
```

`ensureSchema()` выполняется один раз после успешного подключения, поэтому идемпотентность обязательна — встроенные
адаптеры, `umbot-knex-adapter` и `umbot-ydb-adapter` её соблюдают (у YDB-адаптера все колонки таблиц из `dbTables` —
`Utf8`; типы колонок задаются его опцией `tables`). Если таблицу создать не удалось, ошибка пишется в лог, а бот
продолжает работать.

Подключение ленивое: таблицы создаются при первом обращении к базе — на первом запросе после запуска или при явном
`bot.connect()` (задача cron, скрипт миграции, рассылка из отдельного процесса — пример в рецепте 19).
Добавили поле в модель или обновили umbot — что применится к базе само, а что нуждается в миграции, описывает
[рецепт 25](#рецепт-25-обновление-схемы-базы-данных).

### Рецепт 19: Рассылка по расписанию

Еженедельный дайджест, напоминание «вы давно не заходили», очистка старых записей — работа без входящего запроса.
Встроенного планировщика нет (как и у других фреймворков ботов): задачу запускает внешний планировщик, а скрипт
подключается к БД, делает работу и завершается.

Пусть бот запоминает время визита — не чаще раза в час, чтобы не добавлять запись в БД на каждое сообщение:

```ts
const HOUR = 60 * 60 * 1000;

bot.use(async (ctx, next) => {
    if (Date.now() - Number(ctx.userData.lastVisit ?? 0) > HOUR) {
        ctx.userData.lastVisit = Date.now();
    }
    await next();
});
```

Скрипт рассылки использует ту же настройку бота (адаптеры, БД, токены), но не запускает сервер. Удобно вынести
настройку в общий модуль, который подключают и сервер, и скрипт:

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
        // userData хранится в таблице UsersData: поле data — JSON-строка
        const res = await new UsersData(bot.getAppContext()).where({ platform: T_TELEGRAM });
        const rows = res.status && Array.isArray(res.data) ? res.data : [];
        const sleepers = rows
            .filter((row) => {
                const data = typeof row.data === 'string' ? JSON.parse(row.data) : row.data;
                const lastVisit = Number(data?.lastVisit ?? 0);
                return lastVisit > 0 && Date.now() - lastVisit > WEEK;
            })
            .map((row) => String(row.userId));

        const { sent, failed } = await bot.broadcast(
            sleepers,
            { text: 'Давно не виделись! Загляните — у нас новые задания.', buttons: ['Играть'] },
            T_TELEGRAM,
        );
        console.log(`Доставлено ${sent.length}, не доставлено ${failed.length}`);
    } finally {
        await bot.close(); // закрывает БД — без него открытый пул держал бы процесс
    }
}

main().catch((e) => {
    console.error(e);
    process.exitCode = 1;
});
```

Запуск — любым планировщиком, по одному экземпляру на расписание:

```bash
# crontab: каждый день в 12:00
0 12 * * * cd /app && node dist/jobs/comeBack.js >> logs/jobs.log 2>&1
```

- Скрипт завершается сам: `broadcast` дожидается всех отправок (паузы очереди держат процесс до конца), `close()`
  закрывает БД. `process.exit()` не нужен.
- Таблица UsersData читается целиком — нормально для тысяч пользователей. Для большой базы выберите их на стороне БД:
  с MongoAdapter — `query()` с условием по полю времени, либо храните подписчиков в своей таблице с индексом
  ([рецепт 18](#рецепт-18-свои-таблицы-приложения), условия выборки — в
  [справочнике API](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/api-reference#условия-where--whereone)).
- Повторный запуск не должен слать сообщение второй раз: отметьте отправку (`onResult` у `broadcast`) или выбирайте
  по окну времени, как здесь.
- Где запускать задачи (сервер, Docker, Yandex Cloud) и почему не `setInterval` внутри бота с несколькими репликами —
  [Развертывание, «Фоновые задачи»](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/deployment#фоновые-задачи-cron-таймеры-рассылки).

Не вызывайте `connect()` у самого адаптера: ядро о таком подключении не знает, `bot.close()` его не закроет, а первый
запрос подключится повторно (у некоторых адаптеров это пересоздаёт пул соединений).

### Рецепт 20: Меню из экранов

Меню «Главная → Тарифы / Вопросы → Назад» — набор экранов: у каждого текст и кнопки-переходы. `bot.defineMenu`
собирает его из описания: добавляет кнопку «Назад» экранам с родителем, понимает и нажатие кнопки, и её название,
сказанное голосом или написанное текстом.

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
            text: (ctx) =>
                `Ваш тариф: ${String(ctx.userData.plan ?? 'Базовый')}. Премиум — 299 ₽ в месяц.`,
            parent: 'home',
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

- Нажатие работает всегда: экран, куда ведёт кнопка, записан в её payload. Меню не ломается, если пользователь между
  нажатиями написал что-то другое.
- Название кнопки («тарифы», «назад») узнаётся только среди кнопок показанного экрана; остальной текст уходит обычным
  командам — «назад» в меню и «назад» в форме не мешают друг другу.
- Кнопка экрана может вести не на экран, а в действие: `{ title: 'Купить', payload: buy.payload({ id: 7 }) }`, где
  `buy` — `bot.defineAction`.
- Экран с карточками или длинным списком — `onShow: (ctx) => { ... }`: вызывается после текста и кнопок экрана
  (`Navigation` — рецепт 6). Из любого обработчика вернуть пользователя в меню — `menu.show(ctx, 'home')`, кнопка
  перехода вне меню — `ctx.buttons.addBtn('В меню', '', menu.payload('home'))`.
- Имена меню и экранов входят в payload кнопки (Telegram принимает до 64 байт) — держите их короткими; о слишком
  длинных `defineMenu` предупредит в логе.

Все параметры — в [справочнике API](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/api-reference#меню-из-экранов-definemenu).

## Сценарии, требующие своей реализации

Это не недостатки фреймворка — это просто сценарии, для которых нет готовых примеров в репозитории. Разработчику
придётся реализовать их самостоятельно, опираясь на API.

### Serverless-деплой (Yandex Cloud Functions, AWS Lambda)

В serverless вместо `bot.start()` используйте `bot.webhookEvent(body, headers, clientIp)`: он проверяет подпись
вебхука и возвращает готовый `{ statusCode, body, headers? }` для облачной функции. Для form-urlencoded и
GET-challenge передайте четвёртым аргументом `{ method, url }` — включится тот же ingress, что у `webhookHandle`.
Проект с готовым обработчиком и скриптом
деплоя генерирует `npx umbot create from-flow flow.json --usecloud`; ручной обработчик — в
[Развертывании](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/deployment#serverless).

### Account linking с backend-интеграцией

Полный flow:

1. Пользователь говорит "авторизоваться".
2. Контроллер ставит `this.isAuth = true`.
3. Фреймворк отправляет `start_account_linking` — Яндекс открывает браузер.
4. Браузер редиректит на ваш backend.
5. Backend генерирует access_token, редиректит обратно в Яндекс с `access_token`.
6. Алиса присылает **специальный запрос** с `account_linking_complete_event: true`.
    - В этом запросе: `controller.userEvents.auth.status === true`.
    - В этом запросе: `controller.userToken` **всё ещё null** (токен в этом запросе не передаётся).
7. В **следующих регулярных запросах** (когда пользователь скажет что-то ещё) Алиса присылает
   `session.user.access_token`, и `controller.userToken` будет заполнен.

Backend-часть (между шагами 4–5) в фреймворке не реализована — пишете сами.

### Quota management для медиа Алисы

Фреймворк кэширует загруженные медиа, но не показывает оставшуюся квоту (1 ГБ на аккаунт). Можно через
`YandexImageRequest.checkOutPlace()`:

```ts
import { YandexImageRequest } from 'umbot/plugins';

// Порядок аргументов конструктора: oauth, skillId, appContext.
// Если передать null вместо oauth, будет использован токен из appConfig.tokens.alisa.token.
const req = new YandexImageRequest(null, 'skill_id', controller.appContext);

// При необходимости токен можно задать явно (без префикса "OAuth " —
// setOAuth добавит его сам):
req.setOAuth('y0_AgAAAA...');

const res = await req.checkOutPlace();
if (res) {
    // Значения used/total приходят в байтах
    console.log(`Used: ${res.used} / Total: ${res.total}`);
}
```

### Использование `YANDEX.CONFIRM` / `YANDEX.REJECT` для yes/no диалогов

Алиса распознаёт "да"/"нет" автоматически как built-in интенты. Можно использовать без настройки в Яндекс.Диалогах:

```ts
public action(intentName: string | null): void {
    if (this.nlu.isIntentConfirm(this.userCommand || '')) {
        // пользователь сказал "да", "конечно", "хорошо", ...
    }
    if (this.nlu.isIntentReject(this.userCommand || '')) {
        // "нет", "не надо", "отмена", ...
    }
}
```

### Atomic-операции с БД

`UsersData.save()` делает upsert (select → insert/update). Если нужны транзакции — используйте `model.query(cb)` с
MongoAdapter:

```ts
const userData = new UsersData(this.appContext);
await userData.query(async (client, db) => {
    const session = client.startSession();
    await session.withTransaction(async () => {
        // атомарные операции
    });
});
```

### Логирование в Sentry/Datadog

Через `setLogger`:

```ts
bot.setLogger({
    error: (msg, meta) => Sentry.captureException(new Error(msg), { extra: meta }),
    warn: (msg, meta) => Sentry.captureMessage(msg, 'warning', { extra: meta }),
    // ...
});
```

### WebSocket-уведомления

Не входит в фреймворк. Используйте `bot.send(userId, text, platform)` в связке с внешним WS-сервером.

### Игра на двоих: общее состояние и тайм-аут хода

`userData` у каждого пользователя свой, поэтому партию (доска, чей ход, срок хода) храните в своей таблице
([рецепт 18](#рецепт-18-свои-таблицы-приложения)), а в `userData` игрока — только id партии. Ответ ходившему —
обычный `ctx.text`, сопернику — `bot.send()`:

```ts
// GameModel, renderBoard, opponentOf, finishGame — код вашей игры
const move = bot.defineAction<{ cell: number }>('move');

move.handle(async (data, ctx) => {
    const game = new GameModel(ctx.appContext); // своя модель: gameId, board, turn, playerX, playerO, deadline
    if (!(await game.whereOne({ gameId: String(ctx.userData.gameId) }))) {
        return 'Партия не найдена';
    }
    if (Date.now() > Number(game.state.deadline)) {
        return finishGame(game, 'Время на ход вышло'); // срок проверяется при каждом запросе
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
        await finishGame(game, 'Соперник недоступен'); // заблокировал бота — не держим партию открытой
    }
});
```

- **Тайм-аут — не `setTimeout`.** Таймер живёт в памяти процесса: он теряется при рестарте, в serverless (каждый
  вызов может попасть в новый экземпляр) и срабатывает не в той реплике. Храните срок (`deadline`) в записи партии и
  проверяйте его при каждом входящем запросе, а брошенные партии закрывайте задачей по расписанию
  ([рецепт 19](#рецепт-19-рассылка-по-расписанию)): она выбирает партии с истёкшим сроком и сообщает игрокам.
- **Несколько реплик.** Два игрока могут попасть в разные процессы одновременно. Проверка «чей ход» и запись хода
  должны быть одной операцией в БД — с MongoAdapter это `updateOne` с условием `{ gameId, turn }` через `query()`
  (см. «Atomic-операции с БД» выше); обычный `update()` перезапишет запись целиком.
- **Тесты.** Два игрока в `BotTest` — чередуйте `bot.simulate(текст, { userId: 'a' })` и `{ userId: 'b' }`, а
  `bot.send` замените моком (`jest.spyOn(bot, 'send')`).
- **Голосовые платформы** написать сопернику не могут: на Алисе и Марусе ход соперника игрок узнает только своим
  следующим запросом.

### Редактирование отправленного сообщения

В едином API ссылку на доставленное сообщение возвращают `bot.sendTo()` и `bot.replyTo()`, а правят её
`bot.editMessage()` и `bot.deleteMessage()` (Telegram и VK — текст, MAX — текст и клавиатура; платформа без
возможности честно отклоняется `BotUnsupportedError`). Для сообщения, с которым пользователь взаимодействует прямо
сейчас (нажатие кнопки), готовая ссылка — `ctx.messageRef`. В играх и счётчиках доска меняется на месте:

```ts
bot.addAction('refresh', async (_, ctx) => {
    const text = `Обновлено в ${new Date().toLocaleTimeString('ru-RU')}`;
    const ref = ctx.messageRef; // ссылка на сообщение с нажатой кнопкой
    if (!ref) {
        ctx.text = text; // платформа не дала id сообщения — отправим новым сообщением
        return;
    }
    const edited = await bot.editMessage(ref, text);
    if (edited) {
        await ctx.api?.answerCallback(''); // снять «часики» с кнопки (Telegram)
        ctx.skipAutoReply = true; // сообщение уже обновлено — новое не отправлять
    } else {
        ctx.text = text; // не вышло (причина в логе) — отправим новым сообщением
    }
});
```

Проактивные доски (счётчик игры, который живёт без пользователя) строятся так же: `const ref = await
bot.sendTo({ platform: 'telegram', chatId }, 'Счёт: 0')` — позже `bot.editMessage(ref, 'Счёт: 1')`.

Платформенные вызовы остаются для того, чего в едином API нет (например, заменить inline-клавиатуру отредактированного
сообщения на Telegram): `editMessageText` через `TelegramRequest.call(метод, chatId, параметры)`; так же вызывается
любой метод Bot API без отдельной обёртки (`pinChatMessage`, `sendInvoice`):

```ts
import { T_TELEGRAM, TelegramRequest } from 'umbot/plugins';

const chatId = ctx.platformOptions.requestData?.telegram?.chatId ?? ctx.userId;
const result = await new TelegramRequest(ctx.appContext).call('editMessageText', String(chatId), {
    message_id: ctx.messageId, // у нажатия кнопки — id сообщения с этой кнопкой
    text,
    reply_markup: { inline_keyboard: [[{ text: 'Обновить', callback_data: 'refresh' }]] },
});
```

В MAX для нажатий на кнопки есть и опция адаптера
`new MaxAdapter(token, { max_callback_edit_message: true })` — ответ заменяет сообщение с кнопкой без явного
редактирования. `call()` берёт токен из настроек бота, держит тайм-аут и при ошибке возвращает `null`, записав причину
в лог (токен в логе маскируется).

### Платежи и подписка

Платёжных API (Telegram Payments, VK Pay) в едином API нет. Схема, которая работает на всех платформах:

1. Кнопка-ссылка на страницу оплаты: `ctx.buttons.addLink('Оплатить', checkoutUrl)`, где в `checkoutUrl` — id
   пользователя и платформа (подписанные вашим backend, чтобы их нельзя было подменить).
2. Платёжный сервис присылает вебхук об оплате в ваш backend — не в бот.
3. Backend записывает подписку в свою таблицу (пользователь, платформа, дата окончания, id платежа) и сообщает
   пользователю: `bot.send(userId, 'Оплата получена, премиум включён', platform)`.
4. Платный раздел проверяет дату окончания (`until > Date.now()`), а не флаг — просрочка отработает на первом же
   запросе без фоновых задач. Удобно сделать это своим middleware, который не вызывает `next()` для платных команд
   без подписки (как писать свои — в [Middleware](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/middleware)).

### i18n с плюрализацией

Для типовых случаев используйте готовый плагин `createI18n` из `umbot/plugins`: каталоги переводов по локалям,
формы множественного числа через `Intl.PluralRules` (для русского one/few/many) и предсказуемый fallback
(`ru-RU` → `ru` → `fallbackLocale`) — разбор и пример в
[GUIDE](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/GUIDE#перевод-на-несколько-языков--плагин-createi18n).
Внешние библиотеки
(`i18next`, `@formatjs/intl`) берите, когда нужны функции сверх этого (ICU-сообщения, загрузка каталогов по сети):
подключите их в слот `i18n` — конвейер ответа пропустит `controller.text` через него перед отправкой,
для любого контроллера (см. рецепт 16):

```ts
import i18next from 'i18next';
import { createPlugin } from 'umbot';

bot.use(
    createPlugin((appContext) => {
        appContext.plugins.i18n = (text: string) => i18next.t(text, { lng: 'ru' });
    }),
);
```

### Загрузка изображений по URL на лету

Если пользователь прислал URL картинки и вы хотите её отправить — фреймворк это умеет (просто передайте URL в
`card.addImage`). Но **нет** готовой функции "скачать картинку, обработать, upload" — нужна своя логика через `fetch`:

```ts
import { promises as fsPromises } from 'node:fs';

bot.addCommand('repost', ['репост'], async (_, bc) => {
    const userUrl = bc.originalUserCommand || '';
    try {
        const res = await fetch(userUrl, {
            signal: AbortSignal.timeout(3000), // не даём чужому URL зависнуть
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const buf = Buffer.from(await res.arrayBuffer());
        const tmpPath = '/tmp/downloaded.jpg';
        await fsPromises.writeFile(tmpPath, buf);
        bc.card.addImage(tmpPath, 'Загружено');
        bc.text = 'Вот ваша картинка.';
    } catch (e) {
        bc.text = 'Не удалось скачать картинку.';
    }
});
```

### Alice-специфичный сценарий: показать список с пагинацией и обработать выбор

Распространённая задача, для которой нет готового примера. Используйте `Navigation` + `card.addImage` (см. рецепт 6 и
раздел про карточки в [руководстве](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/GUIDE#card--карточки)).

### Рецепт 21: Потоковый ответ LLM с «печатает» и отменой

Готовое решение для долгих ответов (LLM-генерация, медленный сервис): один пост + правки вместо
потока отдельных сообщений, индикатор «печатает» при подготовке, отмена через `AbortSignal`.
Сигнатуры и поведение — в
[справочнике API](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/api-reference#typing-и-обновляемый-ответ-typing-streaming);
запускаемый пример — `examples/skills/streaming`.

```ts
bot.setAppConfig({ autoTyping: true }); // «печатает» ядро показывает само при приёме запроса

bot.addCommand('ask', ['спроси'], async (_, ctx) => {
    const stream = bot.streaming(ctx, { updateIntervalMs: 2000 }); // темп правок платформы
    for await (const chunk of llm.chat(ctx.userCommand ?? '')) {
        stream.append(chunk); // синхронно и без исключений: отказ правки уйдёт в лог
    }
    const ref = await stream.finish(); // финальный текст всегда; ошибка отправки — в вызывающий код
});
```

- Чат-платформа без правки сообщений (например, Viber) получает buffered fallback: текст
  уйдёт одним сообщением в `finish()` — код обработчика не меняется.
- В голосовом навыке `bot.streaming(ctx)` пишет буфер в текущий ответ (`ctx.text`), а
  `finish()` возвращает `null`: дождитесь его до возврата из обработчика.
- Сбой API приходит типизированной ошибкой `BotPlatformError` (`kind`, `retryAfterMs`) — см.
  рецепт сравнения категорий в
  [справочнике](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/api-reference#ошибки-платформ-botplatformerror).

### Рецепт 22: Экспорт метрик в Prometheus

Готовый экспортер без внешних зависимостей: копит длительности (сумма + количество) и счётчики
из `metric()` логгера и отдаёт их в текстовом формате Prometheus по собственному HTTP-порту —
Prometheus или Grafana Agent забирают их по `GET /metrics`. Полный список метрик и их labels —
в [справочнике API](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/api-reference#метрики).

```ts
// metricsExporter.ts
import { createServer, type Server } from 'node:http';

/** Экранирует значение label для текстового формата Prometheus. */
function escapeLabel(value: unknown): string {
    return String(value).replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n');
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

    constructor(port: number) {
        this.#server = createServer((_req, res) => {
            res.setHeader('Content-Type', 'text/plain; charset=utf-8');
            res.end(this.render());
        });
        this.#server.listen(port);
    }

    /** Закрывает HTTP-сервер: подключается как destroy плагина — см. ниже. */
    destroy(): void {
        this.#server.close();
    }

    /** Обрабатывает одну метрику: длительность (`_ms`) — сумма и количество, остальное — счётчик. */
    handle(name: string, value: unknown, labels: Record<string, unknown>): void {
        const series = Object.entries(labels)
            .map(([key, label]) => `${key}="${escapeLabel(label)}"`)
            .join(',');
        const id = `${name}|${series}`;
        if (typeof value === 'number' && name.endsWith('_ms')) {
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
        const lines: string[] = [];
        for (const [id, count] of this.#counters) {
            const name = id.slice(0, id.indexOf('|'));
            const series = id.slice(id.indexOf('|') + 1);
            lines.push(`# TYPE ${name} counter`, `${name}${series ? `{${series}}` : ''} ${count}`);
        }
        for (const [id, { sum, count }] of this.#durations) {
            const name = id.slice(0, id.indexOf('|'));
            const series = id.slice(id.indexOf('|') + 1);
            const suffix = series ? `{${series}}` : '';
            lines.push(
                `# TYPE ${name} summary`,
                `${name}_sum${suffix} ${sum}`,
                `${name}_count${suffix} ${count}`,
            );
        }
        return lines.join('\n');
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
  В рецепте он не фильтруется сознательно (рецепт показывает механику); для продакшена
  отфильтруйте `url` из labels или агрегируйте по `method` и `status`.
- `/metrics`-эндпоинт открыт без авторизации — слушайте отдельным портом и закрывайте его
  файрволом от внешних сетей; в ответе только агрегаты, секретов там нет.
- Данные живут в памяти процесса и обнуляются при рестарте — Prometheus сам переживает
  перезапуски экспортера.

**Serverless (Yandex Cloud Functions):** постоянного порта нет — используйте push-модель:
копите те же суммы и счётчики, а выгружайте их HTTP-вызовом в своё хранилище в обработчике
destroy плагина (он дождётся промиса при `bot.close()`):

```ts
bot.use({
    init: (): void => undefined,
    destroy: async (): Promise<void> => {
        await fetch(process.env.METRICS_URL as string, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(Object.fromEntries(counters)),
            signal: AbortSignal.timeout(2000),
        });
    },
});
```

### Рецепт 23: Локализация на несколько языков (плагин createI18n)

Готовый плагин локализации: каталоги переводов, формы множественного числа через встроенный
`Intl.PluralRules` и предсказуемый fallback локалей (`ru-RU` → `ru` → fallback → локаль по
умолчанию). Внешних зависимостей нет. Механику низкоуровневого слота `plugins.i18n` —
[рецепт 16](#рецепт-16-i18n-плагин); сигнатуры — в JSDoc `createI18n`.

```ts
// i18n.ts — каталог и плагин приложения
import type { BotController } from 'umbot';
import { createI18n } from 'umbot/plugins';

// Один резолвер локали на всё приложение: пригодится и для подписей кнопок
export const localeOf = (ctx: BotController): string => String(ctx.userData.locale ?? 'ru');

export const i18n = createI18n({
    catalogs: {
        ru: {
            'menu.title': 'Главное меню',
            'cart.items': {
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
// Ключ в ctx.text переведёт плагин; параметры и подписи кнопок — вручную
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
  подписывается на стадию `afterHandler` и переводит `ctx.text` на локаль, которую вернул резолвер.
  Слот `plugins.i18n` при этом не занимается, перевод выполняется один раз. Резолвер получает
  контроллер (`userData`, `requestObject`, `userId`, `appType`). `null`/`undefined` — перевод
  в `defaultLocale`; ошибка резолвера логируется, ответ уходит без перевода. Помните, что
  `userData` — данные разговора: в группе язык будет общим для чата, личный язык пользователя
  храните отдельно по `ctx.userId`.
- **Без `getLocale`**: авто-перевод идёт через слот `plugins.i18n` и всегда
  в `defaultLocale` — слот не получает контекст запроса. Для многоязычного каталога
  плагин предупреждает об этом при подключении. Чужой слот не перезаписывается.
- **Авто-перевод работает для любого контроллера**: с `getLocale` — в стадии `afterHandler`,
  без него — в конвейере ответа (`Bot.#getPlatformContent`). Свой контроллер, унаследованный
  от `BotController`, получает переведённый `ctx.text` без вызова `super.action(...)`.
- **Нет ключа** — `t()` возвращает сам ключ (никаких исключений); формы множественного числа
  без нужной категории уходят в обязательную `other`. Отсутствующий параметр `{name}` остаётся
  в тексте — потеря видна сразу. Код локали нормализуется (`ru_RU` → `ru-RU`); некорректный
  код локали или запись без `other` не бросают исключение — перевод вернёт сам ключ.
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
| `tts` голосовых платформ                                     | нет         | переводится только `ctx.text`; озвучка собирается до перевода                                      |
| `bot.send`, `sendTo`, `broadcast`, исходящий `streaming`     | нет         | вне turn, переводите текст вручную                                                                 |
| Буфер `streaming(ctx)` в голосовом ответе                    | да          | текст становится `ctx.text` текущего запроса                                                       |
| `sendInInit` (служебные ack/ping)                            | нет         | это не пользовательский ответ                                                                      |

### Рецепт 24: Поддержка с историей и LLM-агентом

История и LLM вынесены в `umbot/extPlugins` и включаются явно. Коннектор берёт контекст из истории, а ответ
записывается обычным плагином истории после обработки turn.

```ts
import { Bot, BotPlatformError } from 'umbot';
import { TelegramAdapter } from 'umbot/plugins';
import { createLlmConnector, createMessageHistory, DbMessageHistoryStore } from 'umbot/extPlugins';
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
            signal: request.signal, // дедлайн и отмена коннектора
            body: JSON.stringify({
                model: 'gpt-4o-mini',
                messages: request.messages,
                tools: request.tools,
                max_tokens: request.maxOutputTokens,
            }),
        });
        if (!res.ok) {
            throw new BotPlatformError('LLM HTTP error', { kind: 'server' });
        }
        const data = (await res.json()) as { text?: string };
        return { text: data.text ?? '' };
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
    store: (appContext) => new DbMessageHistoryStore(appContext),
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

- Без `store` и DB-адаптера история пишется в память; с адаптером — в таблицу `MessageHistory`, создаваемую лениво.
- `LlmError(kind: 'timeout'|'rate_limit'|'budget'|...)` отдаёт категорию, нативная причина — в `cause`.
- Инструменты с побочными эффектами должны быть идемпотентны между ходами: коннектор устраняет дубли только внутри
  одного `reply`.
- Retrieval не встроен: найденные документы подмешивайте в `system` или сообщения контекста.

Подробности — [История сообщений](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/message-history) и [LLM-коннектор](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/llm).

### Рецепт 25: Обновление схемы базы данных

Схему с базой сверяет адаптер, а не разработчик. После подключения фреймворк передаёт ему описания таблиц — встроенные
(`DB_TABLES_SCHEMA`) и ваши из `appConfig.dbTables` ([рецепт 18](#рецепт-18-свои-таблицы-приложения)), — и адаптер
создаёт то, чего в базе ещё нет. Отдельной команды нет: изменили описание — перезапустили бот. Схема применяется при
первом обращении к базе: на первом запросе после запуска или в `bot.connect()`.

| Что изменилось                                             | FileAdapter, MongoAdapter                       | SQL-адаптер                                                                                      |
| ---------------------------------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Новая таблица — своя или встроенная после обновления umbot | файл или коллекция появляется при первой записи | таблица создаётся                                                                                |
| Новое поле модели                                          | ничего делать не нужно                          | колонка добавляется                                                                              |
| Новый индекс существующей таблицы                          | MongoDB создаёт индекс                          | зависит от адаптера: `umbot-ydb-adapter` добавит, `umbot-knex-adapter` — нет, создайте миграцией |
| Смена типа или ключа, переименование или удаление колонки  | схемы нет — не применимо                        | не применяется: нужна миграция                                                                   |
| Изменение данных (переименовать ключ в `userData`)         | нужен скрипт                                    | нужен скрипт                                                                                     |

SQL-адаптеры — внешние пакеты [umbot-knex-adapter](https://github.com/max36895/umbot-knex-adapter) и
[umbot-ydb-adapter](https://github.com/max36895/umbot-ydb-adapter). Что `ensureSchema()` обязан делать, а что нет,
описано в [спецификации внешних адаптеров](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/external-db-adapter-spec).

**Добавили поле.** Описание таблицы и модель не связаны автоматически — правьте оба места: поле появляется в
`attributeLabels()` и `rules()` модели и в `fields` описания. Лимит длины задают `max` правила и `maxLength` описания —
держите их равными.

```ts
// src/models/RoomModel.ts
import { AppContext, IModelRules, IModelState, Model } from 'umbot';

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

После деплоя первый запрос вызовет `ensureSchema()`, и SQL-адаптер добавит колонку `title`. Если поле добавить только
в модель, на FileAdapter и MongoDB всё заработает, а на SQL-базе запись не сохранится — причину адаптер напишет в лог.
В описании есть только строковые типы (`string`, `text`): число в такой колонке хранится строкой. Типизированные
колонки задаются опциями адаптера (например, `tables` у `umbot-ydb-adapter`) или миграцией.

**Изменение, которое адаптер не применит.** Смену типа или ключа, переименование и удаление колонки, перезапись данных
`ensureSchema()` не выполняет — он только добавляет недостающее. Такие изменения делает разовый скрипт на том же боте:
`createBot()` из [рецепта 19](#рецепт-19-рассылка-по-расписанию), `bot.connect()`, работа с моделями, `bot.close()`.
DDL своей базы выполняют через `model.query()` — callback получает клиент адаптера (раздел «Произвольные запросы» в
[руководстве по адаптеру БД](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/dbAdapter)). Данные меняют
моделями: `where()` выбирает записи, `init()` загружает запись в модель, `update()` сохраняет.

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
            // У обновлённой записи поля phone уже нет — повторный запуск ничего не меняет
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

Запуск — как у задач из рецепта 19: `npm run build && node dist/jobs/migrate.js`, один раз при деплое. Для большой базы
выбирайте записи порциями на стороне БД.

**Схема должна быть готова до первого запроса.** Так бывает, когда у аккаунта приложения нет прав на DDL или реплик
несколько и DDL должен отработать один раз, до трафика. Шаг деплоя вызывает `ensureSchema()` напрямую и проверяет
его результат. `bot.connect()` сообщает о подключении к БД, а сбой подготовки схемы пишет в лог.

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

Если у аккаунта приложения нет прав на DDL, отключите в адаптере подготовку схемы (у `umbot-knex-adapter` и
`umbot-ydb-adapter` — `ensureSchema: false` в опциях адаптера): иначе каждый процесс будет писать в лог ошибку. Скрипт
при этом запускайте под аккаунтом с правами на DDL — сам флаг `ensureSchema` в `createBot()` читайте из переменной
окружения, как токены платформ.

**Обновили umbot.** Новые встроенные таблицы и колонки появляются в `DB_TABLES_SCHEMA` — адаптер создаст их сам после
обновления пакета. Смену ключа или типа у существующей таблицы адаптер не применит: о таких изменениях читайте в
CHANGELOG релиза (блок «Миграция»), SQL для своей базы — в README адаптера. Пример — составной ключ `UsersData` из
3.1.4: SQL для PostgreSQL и MySQL приведён в README `umbot-knex-adapter`. Таблица истории `MessageHistory` создаётся
лениво при первой записи; если схему в вашей базе создаёт миграция, её описание экспортируется как
`MESSAGE_HISTORY_TABLE` ([История сообщений](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/message-history)).

Сбой подготовки схемы бот не останавливает: ошибка пишется в `error.log`, а запросы к отсутствующим таблицам
завершаются ошибкой базы — данные пользователя не сохраняются. Поэтому после деплоя проверяйте `error.log` или
применяйте схему шагом деплоя.
