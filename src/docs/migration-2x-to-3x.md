# Миграция с umbot 2.x на 3.0

В 3.0 платформы и базы данных стали подключаемыми адаптерами, а запуск приложения изменился:
`run()` больше не принимает класс контроллера. Поэтому миграция — это не только замена импортов,
но и перенос регистрации платформ и хранилища. Пройдите по шагам ниже, затем проверьте ответы и
сохранение `userData` на каждой платформе, которую использует приложение. Примеры с пометкой
«Раньше» показывают синтаксис 2.x и нужны только для сравнения.

## Что изменилось в 3.0

- Платформы вынесены в адаптеры и подключаются через `bot.use()`. Можно держать только нужные
  интеграции и добавлять свои.
- Регулярные выражения стали настраиваемыми: с 2.2.x поддерживается re2, а свою реализацию можно
  подключить через слот `regExp`.
- Добавлен `send` для активных рассылок без входящего запроса.
- NLU-провайдер и переводы подключаются через `appContext.plugins.nlu` и
  `appContext.plugins.i18n`.
- Минимальная версия Node.js — 20.20.2 (`engines` в `package.json`); поддержка Node.js 18
  закончилась.
- Поиск по regex использует группировку и кэширование. При большом числе команд с регулярными
  выражениями помогает re2 и `setCustomCommandResolver`.
- Шаг, привязанный к предыдущему интенту (`controller.oldIntentName`) или к интенту из NLU,
  ищется напрямую по реестру шагов, без перебора всех команд.
- Обработчики команд могут быть асинхронными.
- У `webhookHandle` появился третий callback-аргумент для переопределения ответа; `run`
  принимает `auth` (третий аргумент) и `clientIp` (четвёртый).

## Платформы: от встроенной логики к адаптерам

В 2.x работа с платформами была зашита в ядро. В 3.0 приложение должно явно зарегистрировать
адаптеры. Это делается тремя способами в зависимости от того, сколько платформ нужно.

Все платформы сразу:

```ts
import { Bot } from 'umbot';
import { fullPlatforms } from 'umbot/plugins';

const bot = new Bot();
bot.use(fullPlatforms); // подключает все доступные платформы
```

Только голосовые или только чат-платформы:

```ts
import { Bot } from 'umbot';
import { botPlatforms, voicePlatforms } from 'umbot/plugins';

const voiceBot = new Bot().use(voicePlatforms); // Алиса, Маруся, SmartApp
const chatBot = new Bot().use(botPlatforms); // Telegram, VK, MAX, Viber
```

Конкретные адаптеры — когда нужны не все платформы или разные токены:

```ts
import { Bot } from 'umbot';
import { AlisaAdapter, MarusiaAdapter } from 'umbot/plugins';

const bot = new Bot();
bot.use(new AlisaAdapter()); // платформа Алисы
bot.use(new MarusiaAdapter()); // платформа Маруси
```

Адаптеры можно комбинировать: например, одновременно подключить Алису и Telegram-бота. Список
всех доступных «из коробки» адаптеров — в экспорте `adapters` из `umbot/plugins`.

## Запуск приложения и контроллер

В 3.x сигнатура `run()` изменилась: `run(appType, content, auth, clientIp)`. Первым аргументом
передаётся тип платформы, а не класс контроллера. Класс контроллера задаётся один раз через
`initBotController` (или конструктор `Bot`).

Раньше (2.x):

```ts
import { Bot, Alisa, T_ALISA } from 'umbot';

const bot = new Bot(T_ALISA);
const controller = new Alisa(bot._appContext);
bot.run(controller, T_ALISA);
```

Сейчас:

```ts
import { Bot } from 'umbot';
import { AlisaAdapter, T_ALISA } from 'umbot/plugins';

const bot = new Bot(T_ALISA);
bot.use(new AlisaAdapter());
// content обязателен: без него (или без предварительного setContent) run() бросит ошибку.
// Payload должен быть валидным запросом Алисы: без version/session адаптер не опознает платформу.
bot.run(
    T_ALISA,
    JSON.stringify({
        version: '1.0',
        session: { message_id: 0, session_id: 'local', skill_id: 'local_test', user_id: 'user-1' },
        request: { command: 'привет', original_utterance: 'привет', type: 'SimpleUtterance' },
    }),
).catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
```

## Звуки: `SoundConstants` вместо платформенных классов

Звуки и звуковые эффекты перенесены в `SoundConstants`. Это единый формат: приложение задаёт
эффект, не привязываясь к платформе, а адаптер приводит его к своему виду. У голосовых платформ
(Алиса, Маруся) неподдерживаемые эффекты заменяются или удаляются из `tts`; чат-платформы
(Telegram, VK и другие) собирают аудио отдельным механизмом — через SpeechKit и отправку
аудиофайлов.

Раньше (2.x):

```ts
import { AlisaSound } from 'umbot';

controller.tts = `${AlisaSound.S_AUDIO_GAME_WIN} `.repeat(i).trim();
```

Сейчас:

```ts
import { SoundConstants } from 'umbot';

controller.tts = `${SoundConstants.S_AUDIO_GAME_WIN} `.repeat(i).trim();
```

## База данных

В 3.0 встроенного подключения к базе нет: адаптер нужно подключить явно. Для локального файла
подходит `FileAdapter`, для MongoDB — `MongoAdapter`. Параметры соединения берите из окружения:
`DB_HOST` и `DB_NAME`, а при аутентификации — `DB_USER` и `DB_PASSWORD`.

```ts
import { Bot } from 'umbot';
import { MongoAdapter } from 'umbot/plugins';

const bot = new Bot().setAppConfig({ env: '.env' }).use(new MongoAdapter());
```

Одновременно может быть активен только один адаптер базы данных: если подключить второй, будет
использован последний. Свой адаптер пишется от `BaseDbAdapter` — контракт и пример описаны в
[руководстве по адаптерам БД](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/dbAdapter).

Раньше (2.x) своё подключение наследовалось от `DbControllerModel` и подключалось так:

```ts
bot.use(new DbConnect());
```

Сейчас класс наследуется от `BaseDbAdapter` из `umbot/plugins`, реализует операции драйвера и
подключается тем же `bot.use()`. Демонстрационный пример лежит в
`examples/skills/userDbConnect` этого репозитория.

## Своя платформа

В 2.x своя платформа наследовалась от `TemplateTypeModel`, и подключить можно было только одну
такую платформу. В 3.0 адаптер наследуется от `BasePlatformAdapter` из `umbot/plugins`, а
подключается через `bot.use()`; своих платформ можно зарегистрировать сколько нужно. Контракт
описан в [руководстве по адаптеру платформы](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/platformAdapter),
готовый пример — в `examples/skills/UserApp`.

Раньше (2.x):

```ts
import { BotTest, IBotTestParams } from 'umbot/test';
import skillStorageConfig from '../../config/skillStorageConfig';
import skillDefaultParam from '../../config/skillDefaultParam';
import { UserAppController } from './controller/UserAppController';
import { UserApp } from './UserTemplate/Controller/UserApp';
import userDataConfig from './UserTemplate/userDataConfig';

const bot = new BotTest();
bot.setAppConfig(skillStorageConfig());
bot.setPlatformParams(skillDefaultParam());
bot.initBotController(UserAppController);

const params: IBotTestParams = {
    isShowResult: true,
    isShowStorage: false,
    isShowTime: true,
    userBotClass: UserApp,
    userBotConfig: userDataConfig,
};
bot.test(params);
```

Сейчас:

```ts
import { BotTest, IBotTestParams } from 'umbot/test';
import skillStorageConfig from '../../config/skillStorageConfig';
import skillDefaultParam from '../../config/skillDefaultParam';
import { UserAppController } from './controller/UserAppController';
import { UserAdapter } from './UserTemplate/Adapter/UserAdapter';

async function main(): Promise<void> {
    const bot = new BotTest();
    bot.use(new UserAdapter()); // платформа больше не передаётся через userBotClass
    bot.setAppConfig(skillStorageConfig());
    bot.setPlatformParams(skillDefaultParam());
    bot.initBotController(UserAppController);

    const params: IBotTestParams = {
        isShowResult: true,
        isShowStorage: false,
        isShowTime: true,
    };
    try {
        await bot.test(params);
    } finally {
        await bot.close();
    }
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
```

## Проверка после миграции

1. Приложение запускается без ошибок «не удалось определить платформу» — адаптеры подключены.
2. `run()`/`webhookEvent()` получают валидный payload платформы; проверьте ключевые сценарии,
   а не дословное совпадение ответов.
3. `userData` читаются и сохраняются: подключённый адаптер БД видит прежние записи. В 3.0–3.1 ключ
   личного диалога не изменился; в 3.2 групповой ключ стал `userId_chatId[_threadId]`, поэтому
   групповые шаги и счётчики начинаются заново (см. «Миграция с 3.1.x» в CHANGELOG).
4. Звуки и TTS на голосовых платформах звучат как раньше, на чат-платформах уходят через
   SpeechKit.
5. Своя платформа отвечает через новый адаптер, свои запросы к БД идут через `BaseDbAdapter`.
