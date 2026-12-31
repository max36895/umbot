# Создание адаптера платформы

Адаптер нужен, когда вы подключаете новый канал или поддерживаете свой протокол. Он переводит
сообщение платформы в данные, с которыми работает обработчик команды, а затем преобразует
ответ приложения в формат этой платформы. Поэтому приветствие, шаги регистрации и работу с
состоянием можно оставить в существующих обработчиках. Для платформы, которую umbot уже
поддерживает, воспользуйтесь [руководством по подключению готового адаптера](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/platform-integration).

## Содержание

- [Базовая настройка](#базовая-настройка)
- [Рабочий адаптер для текстовой команды](#рабочий-адаптер-для-текстовой-команды)
- [Идентификатор платформы](#идентификатор-платформы)
- [Определение платформы](#определение-платформы)
- [Разбор запроса](#разбор-запроса)
- [Тип платформы](#тип-платформы)
- [Формирование ответа](#формирование-ответа)
- [Кнопки](#кнопки)
- [Карточки и звуки](#карточки-и-звуки)
- [Подпись вебхука](#подпись-вебхука)
- [Расширенные настройки](#расширенные-настройки)
- [Проверка и публикация](#проверка-и-публикация)
- [Готовые адаптеры](#готовые-адаптеры)
- [Рекомендации](#рекомендации)
- [Справочник опциональных методов](#справочник-опциональных-методов)

## Базовая настройка

В корне TypeScript-проекта с umbot создайте адаптер и запустите его тесты.
Если вы создали проект через CLI umbot, используйте Node.js 24 или новее. Это LTS-ветка
с длительной поддержкой и обновлениями безопасности; на неё рассчитаны шаблон проекта,
Docker-образ и workflow деплоя. Сам пакет `umbot` работает и на Node.js 20.20.2.

```bash
npx umbot add platform MyPlatform
npm run build
node --test dist/platforms/MyPlatformAdapter.test.js
```

CLI создаст `src/platforms/MyPlatformAdapter.ts` и `src/platforms/MyPlatformAdapter.test.ts`.
Тесты проверяют распознавание запросов, адрес группового чата, вызов команды и обработку
служебных событий. Они используют условный формат обновлений и работают без токена.
В каркасе места, которые нужно заменить для реальной платформы, отмечены `TODO`.
Начните с формата входящего запроса и адреса API отправки. Примеры вложений,
редактирования сообщений и проверки HTTP-входа есть в комментариях к каркасу.
Используйте те, которые поддерживает ваша платформа. Подключайте каркас к публичному
вебхуку после настройки её протокола и [проверки источника запросов](#подпись-вебхука).

Прежде чем менять каркас, разберём на отдельном примере, как одна реплика доходит до
обработчика и превращается в HTTP-ответ.

### Рабочий адаптер для текстовой команды

Учебный протокол принимает JSON с полями `source`, `userId`, `messageId` и `text`.
Приложение должно распознать платформу и найти команду для реплики «ПРИВЕТ». Для этого адаптер
заполняет контроллер — объект текущего запроса. Идентификатор пользователя попадёт в ответ,
а исходная и нормализованная реплики будут доступны отдельно. Если при разборе перепутать
отправителя с адресом чата, состояние может попасть в другой разговор. Если забыть
`userCommand`, диспетчер не найдёт зарегистрированный слот по тексту.

Соберём небольшой адаптер, который принимает текст и возвращает ответ прямо в теле
вебхука. Он покажет полный путь запроса и станет основой для остальных разделов.

Создайте `src/platforms/EchoWebhookAdapter.ts` рядом с каркасом. В основе примера четыре части
контракта: имя платформы, распознавание запроса, заполнение контроллера и сборка ответа.

```ts
import type { BotController } from 'umbot';
import { BasePlatformAdapter } from 'umbot/plugins';

export class EchoWebhookAdapter extends BasePlatformAdapter {
    readonly platformName = 'echo_webhook';
    readonly isVoice = false;

    isPlatformOnQuery(query: unknown): boolean {
        return (
            typeof query === 'object' &&
            query !== null &&
            'source' in query &&
            query.source === this.platformName
        );
    }

    setQueryData(query: unknown, controller: BotController): boolean {
        if (
            typeof query !== 'object' ||
            query === null ||
            !('userId' in query) ||
            typeof query.userId !== 'string' ||
            !query.userId ||
            !('messageId' in query) ||
            typeof query.messageId !== 'number' ||
            !('text' in query) ||
            typeof query.text !== 'string'
        ) {
            return false;
        }

        controller.requestObject = query;
        controller.appType = this.platformName;
        controller.userId = query.userId;
        controller.messageId = query.messageId;
        controller.originalUserCommand = query.text;
        controller.userCommand = query.text.toLowerCase().trim();
        return true;
    }

    getContent(controller: BotController): { text: string | null } {
        return { text: controller.text };
    }

    getQueryExample(
        text: string,
        userId: string,
        count: number,
        _state: Record<string, unknown> | string,
    ) {
        // count — номер сообщения; состояние сессии учебный протокол не использует.
        return { source: this.platformName, userId, messageId: count, text };
    }
}
```

Проверим адаптер без реального вебхука. Подключите его через `bot.use()`, зарегистрируйте команду
`hello` и отправьте запрос через `BotTest.simulate()`. Метод `getQueryExample()` соберёт запрос
в формате платформы, поэтому тест проверит тот же путь, что и настоящий вебхук. Сохраните
проверку в `src/check-adapter.ts`.

```ts
import { strict as assert } from 'node:assert';
import { BotTest } from 'umbot/test';
import { EchoWebhookAdapter } from './platforms/EchoWebhookAdapter.js';

async function main(): Promise<void> {
    const bot = new BotTest().use(new EchoWebhookAdapter());
    try {
        bot.addCommand('hello', ['привет'], (_, controller) => {
            controller.text = `Привет, ${controller.userId}!`;
        });

        const response = await bot.simulate('ПРИВЕТ', {
            platform: 'echo_webhook',
            userId: '42',
        });
        assert.deepEqual(response, { text: 'Привет, 42!' });

        const invalid = await bot.webhookEvent(
            { source: 'echo_webhook', messageId: 2, text: 'привет' },
            {},
        );
        assert.equal(invalid.statusCode, 400);

        console.log('Адаптер передал команду и сформировал ответ.');
    } finally {
        await bot.close();
    }
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
```

В проекте из CLI выполните `npm run build`, затем `node dist/check-adapter.js`. Первый
вызов передаёт «ПРИВЕТ» от пользователя `42` и ждёт ответ «Привет, 42!». Второй отправляет
запрос того же протокола без `userId` и проверяет, что адаптер отклоняет его с HTTP 400.
Для второго запроса в журнале ожидается запись о том, что входные данные не удалось разобрать.
Теперь разберём этот путь по частям — от выбора платформы до возврата ответа. Так проще перенести
пример на реальный протокол.

### Идентификатор платформы

В примере входящий запрос содержит `source: 'echo_webhook'`. Значение совпадает с
`platformName` — постоянным идентификатором, под которым зарегистрирован адаптер.
Если зарегистрировать второй адаптер под тем же именем, он заменит первый.
По этому имени umbot находит параметры платформы и разделяет записи `userData`.
Поэтому пользователь `42` в одной платформе и пользователь `42` в другой хранятся отдельно.
Выберите стабильное имя, чтобы после обновления приложение находило те же записи.

Для имени платформы используйте стабильный идентификатор самой платформы: `telegram`, `vk`,
`max_app`. Так он остаётся понятным и не пересекается с другими адаптерами. Для своего каркаса
сохраните имя, которое подставил CLI, или задайте имя реальной платформы до первого запуска.

В примерах ниже методы показаны фрагментами класса. `abstract` нужен только для того, чтобы IDE не
требовала реализовывать остальные методы; в вашем коде класс будет обычным наследником
`BasePlatformAdapter`.

```ts
import { BasePlatformAdapter } from 'umbot/plugins';

abstract class MyAdapter extends BasePlatformAdapter {
    // Имя, под которым адаптер зарегистрирован и хранит userData.
    platformName = 'my_platform';
}
```

### Определение платформы

Связь между входящим `source` и `platformName` проверяет `isPlatformOnQuery()`. Если подходят
несколько адаптеров, umbot выбирает первый по порядку регистрации. После выбора адаптера
подлинность запроса проверяется по [подписи вебхука](#подпись-вебхука), если платформа её
поддерживает.

Самый надёжный признак — HTTP-заголовок, который платформа добавляет к запросу. Если заголовка
нет или он не гарантирован, переходите к уникальным полям тела. Комбинировать оба способа можно,
но заголовок должен проверяться первым. Пример для Telegram:

```ts
import { BasePlatformAdapter } from 'umbot/plugins';

abstract class TelegramAdapter extends BasePlatformAdapter {
    isPlatformOnQuery(query: unknown, headers?: Record<string, unknown>): boolean {
        // Заголовок с секретом однозначно указывает на Telegram.
        if (headers?.['x-telegram-bot-api-secret-token']) return true;

        // Запасной признак: у любого обновления Telegram есть update_id.
        const q = query as { update_id?: number };
        return typeof q.update_id === 'number';
    }
}
```

Пример для Алисы, которая не передаёт отдельного заголовка:

```ts
import { BasePlatformAdapter } from 'umbot/plugins';

abstract class AlisaAdapter extends BasePlatformAdapter {
    isPlatformOnQuery(query: unknown): boolean {
        // Платформа определяется по набору полей запроса.
        const q = query as { request?: unknown; version?: string; session?: unknown };
        return Boolean(q.request && q.version && q.session);
    }
}
```

Этот признак подходит, только если Маруся не подключена: она присылает такой же набор полей.
Встроенный адаптер дополнительно различает платформы по `meta.client_id`
(`yandex.searchplugin` — Алиса, `MailRu` — Маруся) и `session.application.application_id`.

### Разбор запроса

`setQueryData()` — ключевой этап. Ошибки при заполнении могут привести к некорректной работе
приложения с вашим адаптером: команды не находятся, `userData` смешивается между пользователями,
ответ уходит не тому адресату. Поэтому проверяйте поля до записи в контроллер.

После выбора адаптера `setQueryData()` проверяет данные и переносит их в контроллер.
В примере исходное «ПРИВЕТ» остаётся в `originalUserCommand`, а в `userCommand` попадает
«привет». `userCommand` должен содержать текст в нижнем регистре: если его не заполнить или
заполнить с ошибкой, поиск команд перестанет работать — диспетчер не найдёт подходящий слот.
Сохраните исходное тело в `requestObject`, если обработчикам понадобятся вложения или поля,
специфичные для платформы.

`userId` — автор запроса. Если указать его неверно, `userData` попадёт другому пользователю.
`chatId` — адрес ответа; ошибка в нём отправит сообщение не в тот чат. Если автор пишет в группу,
ответ обычно нужно отправить в группу, поэтому укажите её адрес в `chatId`, а для темы — и
`threadId`. Если формат распознан, но обязательного поля нет, верните `false`. На входе вебхука
это даёт HTTP 400, как во второй проверке примера. Для корректного обновления без текстовой
команды, например нажатия кнопки, используйте [обработку событий](#события).

Разбор может быть синхронным или асинхронным. Синхронный предпочтительнее: он не добавляет
ожидания до запуска обработчика. Асинхронный используйте, только если без сетевого запроса
не обойтись. Если платформа требует дополнительных данных для ответа, получайте их там, где
они понадобятся.

```ts
import { BasePlatformAdapter } from 'umbot/plugins';
import { BotController } from 'umbot';

interface IMyQuery {
    user_id?: string;
    chat_id?: string;
    message_id?: number;
    text?: string;
}

abstract class MyAdapter extends BasePlatformAdapter<IMyQuery> {
    setQueryData(query: IMyQuery, controller: BotController): boolean {
        if (!query.user_id || typeof query.message_id !== 'number') return false;

        controller.requestObject = query;
        controller.appType = this.platformName;
        controller.userId = query.user_id;
        controller.chatId = query.chat_id ?? null;
        controller.messageId = query.message_id;
        controller.originalUserCommand = query.text ?? '';
        controller.userCommand = controller.originalUserCommand.toLowerCase().trim();
        return true;
    }
}
```

### Тип платформы

Адаптер передал текст команде — теперь решите, каким будет ответ. Через
`isVoice` адаптер сообщает, что платформа воспроизводит речь. У голосовых платформ нет экрана:
если ответ содержит только `text` без `tts`, платформа промолчит. Поэтому umbot сам заполняет
`tts` из `text`. Для чата такая подстановка не нужна: сообщение видно на экране, а синтез речи
создаёт лишние запросы. Для учебного вебхука с текстовым ответом выставьте `isVoice = false`.
Способ доставки ответа задаётся отдельно в `getContent()`.

```ts
import { BasePlatformAdapter } from 'umbot/plugins';

abstract class MyAdapter extends BasePlatformAdapter {
    isVoice = false; // чат-платформа: ответ отправляется текстом
}
```

`isVoice` — поле экземпляра и единственный источник классификации: его читают ядро и наборы
`botPlatforms`/`voicePlatforms`. Статический метод `BasePlatformAdapter.isVoice()` остался только
устаревшим legacy-шимом для старого кода (`@deprecated`) — переопределяйте поле, а не метод.

### Формирование ответа

Когда команда завершится, в `controller.text` будет «Привет, 42!». Адаптер получает этот текст
в `getContent()` и преобразует его в JSON учебного протокола. В реальной интеграции
платформа либо ждёт содержимое ответа прямо в вебхуке, либо принимает его отдельным
вызовом своего API. От этого зависит реализация `getContent()`.

#### Ответ телом вебхука

Так работают Алиса, SmartApp и Маруся. Платформа ожидает JSON в HTTP-ответе, поэтому метод
возвращает объект.

`processButtons` и `processCards` — процессоры, которые адаптер передаёт в `controller.buttons`
и `controller.card`. Они преобразуют абстрактные кнопки и карточки в формат платформы. В примере
это абстрактные свойства, которые реализует ваш адаптер по контракту платформы.

```ts
import { BasePlatformAdapter } from 'umbot/plugins';
import { BotController, Text, type TButtonProcessing, type TCardProcessing } from 'umbot';

abstract class MyAdapter extends BasePlatformAdapter {
    protected abstract processButtons: TButtonProcessing;
    protected abstract processCards: TCardProcessing;

    async getContent(
        controller: BotController,
        stateData?: Record<string, unknown>,
    ): Promise<object> {
        const buttons = controller.buttons.getButtons(this.processButtons);
        const cards = await controller.card.getCards(this.processCards, controller);

        const response: Record<string, unknown> = {
            // Платформа ограничивает длину текста — обрежьте его.
            text: Text.resize(controller.text, 1024),
            tts: controller.tts,
            buttons,
            card: cards,
            end_session: controller.isEnd,
        };

        // Если платформа хранит состояние диалога, передайте его в своём поле.
        if (controller.platformOptions.stateName && stateData) {
            response[controller.platformOptions.stateName] = stateData;
        }
        return response;
    }
}
```

#### Ответ через API

Некоторые платформы ожидают, что адаптер сам отправит ответ отдельным вызовом API, а вебхуку
достаточно вернуть подтверждение. Так работают Telegram, VK, MAX и Viber.

В примере методы преобразования медиа и `sendMessage` реализует ваш адаптер. Пусть
`sendMessage()` возвращает результат API или `null` при ошибке. Передайте результат в
`checkSendResult()`: по нему фреймворк отличит отправленный ответ от сбоя доставки.

```ts
import {
    BotController,
    Text,
    type TButtonProcessing,
    type TCardProcessing,
    type TSoundProcessing,
} from 'umbot';
import { BasePlatformAdapter } from 'umbot/plugins';

abstract class MyAdapter extends BasePlatformAdapter {
    protected abstract processButtons: TButtonProcessing;
    protected abstract processCards: TCardProcessing;
    protected abstract processSound: TSoundProcessing;
    protected abstract sendMessage(
        controller: BotController,
        recipient: string | number,
        message: { text: string; keyboard: unknown; attachments: unknown; audio: unknown },
    ): Promise<unknown>;

    async getContent(controller: BotController): Promise<string> {
        const recipient = controller.chatId ?? controller.userId;
        if (controller.skipAutoReply || recipient === null) return 'ok';

        const result = await this.sendMessage(controller, recipient, {
            text: Text.resize(controller.text, 4096),
            keyboard: controller.buttons.getButtons(this.processButtons),
            attachments: await controller.card.getCards(this.processCards, controller),
            audio: await controller.sound.getSounds(controller.tts, this.processSound, controller),
        });
        this.checkSendResult(controller, result);
        return 'ok';
    }
}
```

Возвращаемое значение `getContent` попадает в тело HTTP-ответа на вебхук. Если платформа требует специальный
JSON даже после отправки через API, верните его. Если достаточно статуса 200, верните `'ok'`.

Флаг `skipAutoReply` означает, что запрос уже обработан или ответ не требуется. Он выставляется в
`setQueryData` или middleware. Если событие не предполагает ответа, установите `skipAutoReply = true`; иначе
ядро попытается отправить пустой ответ. Если обработчик заполнил `controller.text` и ответ должен уйти, флаг
выставлять не нужно.

### Кнопки

Теперь добавим к ответу действие. Например, на команду «товар» приложение показывает две
кнопки в одном ряду. «Характеристики» и «В корзину» отправляют приложению новое обновление
с данными нажатой кнопки. Такие кнопки называют callback-кнопками. В `payload` положим
имя действия, чтобы при следующем запросе приложение знало, какой обработчик вызвать.

```ts
import type { Bot } from 'umbot';

function registerProduct(bot: Bot): void {
    bot.addCommand('product', ['товар'], (_, controller) => {
        controller.text = 'Кружка «Север»';
        controller.buttons
            .addBtn('Характеристики', null, { action: 'details' })
            .addBtn('В корзину', null, { action: 'buy' })
            .row();
    });

    bot.addAction('details', (_, controller) => {
        controller.text = 'Керамика, 350 мл.';
    });
    bot.addAction('buy', (_, controller) => {
        controller.userData.cartItem = 'north-mug';
        controller.text = 'Кружка добавлена в корзину.';
    });
}
```

Команда заполняет `controller.buttons`, а адаптер в `getContent()` переводит кнопки в формат
платформы. Вызовите `buildKeyboard(controller)` и передайте результат в поле клавиатуры.
Он учитывает ряды из `buttons.row()` и сериализует `payload` в строку, которую платформа
вернёт с нажатием. В этом учебном формате на ряд отведено две кнопки. Для реальной
платформы задайте её лимит и проверьте допустимый размер данных кнопки.

```ts
import type { BotController } from 'umbot';
import { pUtils } from 'umbot/plugins';

interface IWebhookButton {
    text: string;
    callback_data: string;
}

function buildKeyboard(controller: BotController) {
    // Процессор получает абстрактные кнопки и возвращает клавиатуру платформы.
    return controller.buttons.getButtons((buttons) => {
        const platform = String(controller.appType);
        const items: pUtils.IButtonRowItem<IWebhookButton>[] = [];

        for (const button of buttons) {
            // Оставляем callback-кнопки с payload; ссылки платформа обрабатывает иначе.
            if (!button.title || !button.payload || button.url) continue;
            const data = pUtils.serializePlatformPayload(
                button.payload,
                platform,
                controller.appContext,
            );
            // null означает, что payload не сериализуется; такую кнопку пропускаем.
            if (data === null) continue;
            items.push({
                group: button.options?._group,
                item: { text: button.title, callback_data: data },
            });
        }

        if (items.length === 0) return null;
        return {
            // Собираем ряды с учётом лимита платформы: здесь по две кнопки.
            inline_keyboard: pUtils.layoutButtonRows(
                items,
                () => 2,
                platform,
                controller.appContext,
            ),
        };
    });
}
```

В адаптере результат передаётся в поле клавиатуры. `sendMessage` здесь — ваш метод отправки:

```ts
import { BasePlatformAdapter } from 'umbot/plugins';
import { BotController } from 'umbot';

declare function buildKeyboard(controller: BotController): unknown;

abstract class MyAdapter extends BasePlatformAdapter {
    protected abstract sendMessage(
        controller: BotController,
        recipient: string | number,
        message: { text: string; keyboard: unknown },
    ): Promise<unknown>;

    async getContent(controller: BotController): Promise<string> {
        if (controller.skipAutoReply) return 'ok';

        const recipient = controller.chatId ?? controller.userId;
        if (recipient === null) return 'ok';

        await this.sendMessage(controller, recipient, {
            text: controller.text,
            keyboard: buildKeyboard(controller),
        });
        return 'ok';
    }
}
```

Пример преобразует callback-кнопки. Кнопки-ссылки добавьте по формату своей платформы.
Когда кнопок для отправки нет, здесь возвращается `null`. При нажатии платформа присылает,
например, строку `{"action":"buy"}`. Как передать её в зарегистрированный `bot.addAction('buy', ...)`,
показано в [разборе событий](#события). Чтобы сохранять корзину между запросами, настройте
[хранилище `userData`](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/GUIDE#состояние-разговора).

### Карточки и звуки

К кнопкам в ответе можно добавить карточку. Если для изображения платформа ждёт
идентификатор загруженного файла, сначала получите этот идентификатор через её API.
`pUtils.getImageToken()` ищет его по платформе и пути к файлу. Если идентификатор уже
есть в БД, адаптер использует его повторно и экономит вызов API.

Передайте в `upload` функцию вашего клиента, которая загружает файл и возвращает его
идентификатор. После успешной загрузки сохраните результат, чтобы следующий запрос
смог взять его из той же базы.

```ts
import type { BotController, IImageType } from 'umbot';
import { pUtils } from 'umbot/plugins';

async function loadImageToken(
    image: IImageType,
    controller: BotController,
    upload: (path: string) => Promise<string | null>,
): Promise<string | null> {
    // Токен уже есть — загрузка не нужна.
    if (image.imageToken) return image.imageToken;
    const path = image.imageDir;
    if (!path) return null;

    // getImageToken ищет токен в кэше; при промахе вызывает загрузчик.
    return pUtils.getImageToken(path, String(controller.appType), controller, async (model) => {
        // Загрузчик вашей платформы возвращает идентификатор файла.
        const token = await upload(path);
        if (!token) return null;

        model.imageToken = token;
        // Сохраняем в БД, чтобы следующий запрос не загружал файл снова.
        await model.save(true);
        return token;
    });
}
```

В процессоре карточки функция вызывается для каждого изображения:

```ts
const token = await loadImageToken(image, controller, (path) => api.uploadImage(path));
```

Для аудио используется та же схема — `pUtils.getSoundToken()` и модель `SoundTokens`:

```ts
import type { BotController } from 'umbot';
import { pUtils } from 'umbot/plugins';

async function loadSoundToken(
    path: string,
    controller: BotController,
    upload: (path: string) => Promise<string | null>,
): Promise<string | null> {
    return pUtils.getSoundToken(path, String(controller.appType), controller, async (model) => {
        const token = await upload(path);
        if (!token) return null;

        model.soundToken = token;
        await model.save(true);
        return token;
    });
}
```

Чтобы первый пользователь тоже получил ответ без ожидания загрузки, можно
[предзагрузить файлы до запуска приложения](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/GUIDE#предзагрузка-медиа).

Медиа по URL скачивает `pUtils.resolveUploadFile()` через SSRF-безопасный загрузчик и возвращает `File` (локальный путь возвращается как есть). Звуковую разметку голосовых платформ из текста убирает `pUtils.stripSoundMarkup()`, а `pUtils.prepareVoiceSoundInfo()` резолвит пользовательские ключи звуков через переданный загрузчик.

### Подпись вебхука

Проверка формата отвечает только на вопрос, какой протокол перед нами. Она не подтверждает,
кто отправил сообщение. Перед подключением публичного вебхука настройте проверку подписи или
секрета, которые передаёт платформа.

Из коробки адаптер умеет проверять HMAC SHA256. Проверка начинает работать, если заданы два
параметра: `signatureName` — имя HTTP-заголовка с подписью — и токен в
`appContext.appConfig.tokens[platformName].token`. Если оба заданы, каждый запрос проверяется;
если хотя бы одного нет, проверка пропускается. Если платформе нужна подпись исходных байтов,
используйте [обработку HTTP-входа](#http-ingress).

Если подпись устроена иначе, переопределите `isCorrectQuery` и `isSignatureCheckEnabled`.
Пример для платформы, которая передаёт секрет полем в теле запроса:

```ts
import { BasePlatformAdapter, pUtils } from 'umbot/plugins';

abstract class MyAdapter extends BasePlatformAdapter {
    isCorrectQuery(
        query: unknown,
        _headers?: Record<string, unknown>,
        parsedQuery?: unknown,
    ): boolean {
        // Секрет приходит полем в теле запроса. Когда тело пришло строкой,
        // разобранный объект — в третьем аргументе parsedQuery.
        const body = parsedQuery ?? query;
        const received =
            body && typeof body === 'object' && 'secret' in body
                ? (body as { secret?: unknown }).secret
                : null;
        // Ожидаемое значение берём из конфигурации.
        const expected = String(
            this.appContext?.appConfig.tokens[this.platformName]?.secret_key ?? '',
        );
        // Сравниваем за постоянное время, чтобы не выдавать совпадение по символам.
        return Boolean(expected) && pUtils.verifyPlainSecret(expected, received);
    }

    isSignatureCheckEnabled(): boolean {
        // Ядро поймёт, что вебхук защищён, и не будет предупреждать при старте.
        return Boolean(this.appContext?.appConfig.tokens[this.platformName]?.secret_key);
    }
}
```

Если платформа поддерживает подпись, но она не настроена, `bot.start()` выведет предупреждение о незащищённом
вебхуке.

## Расширенные настройки

Базовый адаптер уже принимает текст и отдаёт ответ. Если платформе нужно больше, подключайте
дополнительные возможности. Ниже они сгруппированы по назначению.

- [События и вложения](#обработка-событий-и-файлов) — функционал, позволяющий понять, что
  в приложение пришло событие от пользователя: загрузка файла, нажатие кнопки, служебный запрос.
- [Отправка и редактирование сообщений](#исходящие-операции) — если обработчику нужно
  обратиться к API платформы.
- [Надёжность доставки](#надёжность-доставки) — если платформа повторяет запросы или
  ограничивает частоту.
- [Дополнительные режимы](#дополнительные-режимы) — polling, локальное состояние и другие
  возможности платформы.

### Обработка событий и файлов

Платформа может присылать не только текст. Это могут быть фото и другие файлы, нажатия кнопок,
служебные события. Такие обновления нужно разобрать и передать обработчикам.

#### События

Обычно на действие пользователя платформа присылает отдельное поле или тип обновления.
Чтобы приложение узнало, что это событие, адаптер должен заполнить `controller.eventType`.
Например, в Telegram нажатие кнопки приходит с полем `callback_query`; в других платформах
поле называется иначе, но принцип тот же.

После нажатия «В корзину» приложение получает обновление с payload кнопки. Укажите
`eventType = 'callback'` и передайте в `userCommand` результат
`pUtils.normalizeActionPayload()`. Из `{"action":"buy"}` он извлечёт `buy`, поэтому
диспетчер вызовет зарегистрированный выше обработчик. Полное содержимое кнопки
сохраните в `controller.payload`, чтобы обработчик мог прочитать дополнительные поля.

По той же схеме отличите входящее фото от текста. Для фото укажите `eventType = 'photo'`,
тогда приложение сможет зарегистрировать `bot.addEvent('photo', ...)`. Перечислите
оба события в `supportedEvents`. Этот список нужен при регистрации обработчиков, а
`controller.eventType` указывает тип конкретного запроса.

```ts
import { BasePlatformAdapter, pUtils } from 'umbot/plugins';
import type { Bot, BotController, TEventType } from 'umbot';

interface IMyQuery {
    user_id: string;
    chat_id: string;
    message_id: number;
    text?: string;
    photo?: { file_id: string };
    callback?: { payload?: string | Record<string, unknown> };
}

abstract class MyAdapter extends BasePlatformAdapter<IMyQuery> {
    platformName = 'my_platform';
    supportedEvents: readonly TEventType[] = ['message', 'photo', 'callback'];

    setQueryData(query: IMyQuery, controller: BotController): boolean {
        // Проверяем обязательные поля; без них запрос не разобрать.
        if (!query?.user_id || !query.chat_id || typeof query.message_id !== 'number') {
            return false;
        }

        controller.requestObject = query;
        controller.appType = this.platformName;
        controller.userId = query.user_id;
        controller.chatId = query.chat_id;
        controller.messageId = query.message_id;

        if (query.callback) {
            // Нажатие кнопки: payload становится командой для bot.addAction.
            const payload = query.callback.payload;
            controller.eventType = 'callback';
            controller.payload = pUtils.tryParse<string | Record<string, unknown>>(payload) ?? null;
            controller.originalUserCommand = typeof payload === 'string' ? payload : '';
            controller.userCommand = pUtils.normalizeActionPayload(payload);
        } else {
            // Остальные обновления: фото или обычный текст.
            controller.eventType = query.photo ? 'photo' : 'message';
            controller.originalUserCommand = query.text ?? '';
            controller.userCommand = controller.originalUserCommand.toLowerCase().trim();
        }
        return true;
    }
}

function registerPhotoHandler(bot: Bot): void {
    // Обработчик регистрируется один раз для всех платформ.
    bot.addEvent('photo', (controller) => {
        controller.text = 'Фото получено!';
    });
}
```

Некоторые события нужно обработать отдельно от диалога. Например, изменение сообщения
может обновить журнал, но совпадение текста со слотом команды не должно запускать её
снова. Добавьте `message_edited` в `supportedEvents`, а при разборе такого обновления
выставьте флаги из примера. Вызовется только обработчик `addEvent('message_edited', ...)`.
Если приложению нужен ответ на это событие, уберите `skipAutoReply`.

```ts
import type { BotController } from 'umbot';

function routeEditedMessage(controller: BotController): void {
    controller.eventType = 'message_edited';
    controller.platformOptions.eventHandlersOnly = true;
    controller.skipAutoReply = true;
}
```

Иногда платформа присылает служебный запрос, который не относится к диалогу: проверку
доступности (healthcheck) или подтверждение адреса. Отвечать на него бизнес-логикой не нужно —
это лишняя нагрузка. Задайте `controller.platformOptions.sendInInit` в `setQueryData()` и верните
`true`: фреймворк сразу отдаст готовый ответ и не запустит middleware и команды. Если проверка
происходит ещё до разбора события, используйте [обработку HTTP-входа](#http-ingress).

#### Расширяемые события

Для события без стандартного имени расширьте `IEventTypeRegistry` в публичных типах пакета
адаптера. Имя станет доступно в `supportedEvents`, `controller.eventType` и `bot.addEvent()`.
Данные события обработчик читает из контроллера.

```ts
import type { Bot, TEventType } from 'umbot';
import { BasePlatformAdapter } from 'umbot/plugins';

// Добавляем своё имя в реестр типов.
declare module 'umbot' {
    interface IEventTypeRegistry {
        'my_platform.reaction': { emoji: string };
    }
}

export abstract class MyAdapter extends BasePlatformAdapter {
    // Ядро читает supportedEvents у экземпляра адаптера.
    supportedEvents: readonly TEventType[] = ['message', 'my_platform.reaction'];
}

export function registerReactionHandler(bot: Bot): void {
    // Регистрируем обработчик.
    bot.addEvent('my_platform.reaction', (controller) => {
        controller.text = 'Реакция получена.';
    });
}
```

При разборе события укажите `controller.eventType = 'my_platform.reaction'`. `supportedEvents`
должен быть свойством экземпляра адаптера (как в примере), чтобы фреймворк знал, что это имя поддерживается.

#### Входящие вложения

Если платформа присылает файлы, адаптер может передать их обработчику. Бизнес-логика получает вложения по
запросу и не тратит ресурсы на файлы, которые ей не нужны. Загружать файлы сразу в `setQueryData` не следует:
это добавит сетевые операции в обработку каждого запроса.

```ts
import {
    BasePlatformAdapter,
    downloadAttachmentFile,
    makeAttachment,
    IAttachment,
} from 'umbot/plugins';
import { BotController } from 'umbot';

// Разбор формата платформы и проверка URL — ваша логика.
function readPhoto(queryObject: unknown): { mimeType: string; url: string } | null {
    return null;
}

abstract class MyAdapter extends BasePlatformAdapter {
    getAttachments(controller: BotController): IAttachment[] {
        const photo = readPhoto(controller.requestObject);
        if (!photo) return [];

        return [
            makeAttachment(
                this.platformName,
                {
                    kind: 'photo',
                    mimeType: photo.mimeType,
                    fileName: null,
                    fileSize: null,
                    url: photo.url,
                    native: photo,
                },
                (options) => downloadAttachmentFile(controller.appContext, photo.url, options),
            ),
        ];
    }
}
```

Загрузчик `downloadAttachmentFile` ограничивает размер и время запроса. Для запросов с токеном
задайте разрешённый хост в `options.allowRedirectHosts`, а `redirect: 'error'` — в `requestInit`,
четвёртом аргументе `downloadAttachmentFile`. Если не проверять URL, адаптер может загрузить файл
с нежелательного хоста.

### Исходящие операции

Базовый `getContent` отвечает на входящие запросы. Возможности этого раздела позволяют отправлять сообщения
по инициативе приложения и работать с уже доставленными сообщениями.

#### API-фасад

API-фасад нужен, когда обработчику требуется отправить фото, документ или ответить на нажатие
кнопки. Без фасада каждый обработчик зависел бы от конкретного клиента платформы. Фасад даёт
единый интерфейс: `controller.api.sendPhoto(...)`, `answerCallback(...)`.

Фасад создаётся в методе `createApi`. Если метод не реализован, `controller.api` равен `null`,
и вызовы `controller.api` не выполняются.

```ts
import { BasePlatformAdapter } from 'umbot/plugins';
import { BotController, IControllerApi } from 'umbot';

// Фабрика фасада, реализованная для платформы.
declare function makeMyApi(controller: BotController): IControllerApi;

abstract class MyAdapter extends BasePlatformAdapter {
    createApi(controller: BotController): IControllerApi | null {
        const api = makeMyApi(controller);
        // Возвращаем единый интерфейс; методы делегируют клиенту платформы.
        return {
            sendPhoto: (image, params) => api.sendPhoto(image, params),
            sendDocument: (file, params) => api.sendDocument(file, params),
            sendAudio: (file, params) => api.sendAudio(file, params),
            sendVideo: (file, params) => api.sendVideo(file, params),
            answerCallback: (text, showAlert) => api.answerCallback(text, showAlert),
            can: (method) => api.can(method),
        };
    }
}
```

Голосовым платформам фасад не требуется: ответ формируется телом вебхука.

#### Адресация и редактирование

Методы адресации нужны, когда обработчик работает с конкретным сообщением: отправляет в чат
или тему, редактирует, удаляет, показывает «печатает». Если метод не реализован, операция
завершится ошибкой `BotUnsupportedError` или вернёт `null`. Это лучше молчаливого успеха:
приложение сразу узнает, что платформа операцию не поддерживает.

`getSentMessageId` и `getSentMessageRef` нужны, чтобы после отправки получить ссылку на
сообщение. Без неё `editMessage` и `deleteMessage` не смогут изменить или удалить это сообщение.

- `getSentMessageId(result)` извлекает идентификатор отправленного сообщения из ответа API.
- `getSentMessageRef(result, destination)` уточняет фактический адрес доставки, если платформа преобразует
  его при отправке.
- `editMessage(ref, controller, outcome?)` изменяет сообщение. Третий аргумент —
  `IPlatformOperationOutcome`: адаптер пишет туда `BotPlatformError`, если API отказал, но метод
  вернул `null`. `StreamingReply` берёт оттуда `retryAfterMs` для паузы перед следующей правкой.
- `deleteMessage(ref)` удаляет сообщение.
- `sendTyping(controller)` показывает индикатор «печатает».
- `sendEphemeral(userId, controllerOrText)` отправляет сообщение, видимое только получателю.
- `getMessageTextLimit()` сообщает безопасный предел текста одного сообщения. Ядро использует его,
  чтобы `bot.streaming()` разделил длинный финальный ответ на несколько сообщений. Верните `0`,
  если делить нельзя без потери разметки (например, Telegram при включённом `parse_mode`).

Если идентификатор сообщения уникален только внутри диалога, установите
`controller.platformOptions.messageIdScope = 'conversation'`. По этому признаку `editMessage` и
`deleteMessage` выберут правильный параметр API.

Цитирование `bot.replyTo()` передаётся адаптеру через `platformOptions.replyToMessageId` и
`platformOptions.replyToMessageIdScope`: второе поле говорит, глобальный это ID или ID внутри
диалога (например, `conversation_message_id` VK). Адаптер применяет их в `getContent` при
отправке сообщения; если платформа цитирование не поддерживает, он отправляет обычное
сообщение и предупреждает в лог.

В примере `MyPlatformApi` — клиент API вашей платформы. `editMessage` — обёртка над
`Request.send()`, она возвращает `IRequestSend<{ ok: boolean }>`. Клиент создавайте на каждый
вызов: `Request` и API-клиенты на его основе (`TelegramRequest`, `MaxRequest`, `VkRequest`) хранят
состояние одного запроса и не рассчитаны на параллельные вызовы. У встроенных `TelegramRequest` и
`MaxRequest` ошибку последнего вызова возвращает `getPlatformError()`, а в своём клиенте её
собирает публичный помощник `platformErrorFromRequest(res, { platform, action })` (см. «Ошибки API»).

```ts
import { BasePlatformAdapter } from 'umbot/plugins';
import {
    BotController,
    IMessageRef,
    IPlatformOperationOutcome,
    platformErrorFromRequest,
} from 'umbot';

abstract class MyAdapter extends BasePlatformAdapter {
    async editMessage(
        ref: IMessageRef,
        controller: BotController,
        outcome?: IPlatformOperationOutcome,
    ): Promise<IMessageRef | null> {
        if (ref.chatId == null) return null;
        const api = new MyPlatformApi(controller.appContext);
        // MyPlatformApi.editMessage() возвращает IRequestSend<{ ok: boolean }>.
        const res = await api.editMessage(ref.chatId, ref.messageId, controller.text);
        if (!res.status) {
            // Ошибка с retryAfterMs поможет streaming выбрать паузу.
            if (outcome) {
                outcome.error = platformErrorFromRequest(res, {
                    platform: 'my_platform',
                    action: 'editMessage',
                });
            }
            return null;
        }
        return res.data?.ok ? ref : null;
    }

    async sendTyping(controller: BotController): Promise<boolean> {
        const chatId = controller.chatId ?? controller.userId;
        if (chatId == null) return false;
        const api = new MyPlatformApi(controller.appContext);
        return (await api.sendTyping(chatId)) !== null;
    }
}
```

#### Проактивные сообщения

`send` отправляет сообщение без входящего запроса. Базовая реализация уже работает для чатов:
она оборачивает текст в контроллер и вызывает `getContent`. Дополнительно реализовывать ничего
не нужно.

Флаг `platformOptions.isProactive` помогает выбрать получателя: это аргумент `send()`, а не чат
из прошлого запроса. Если флаг не учитывать, сообщение может уйти не тому адресату.

Темп рассылки ограничивает `sendLimit`. Это отдельная настройка: она не влияет на ответы на
входящие запросы. Пример:

```ts
abstract class MyAdapter extends BasePlatformAdapter {
    sendLimit = 20; // сообщений в секунду
}
```

Если одна отправка выполняет несколько вызовов API, резервируйте слоты методом
`consumeSendLimit(count)`.

### Надёжность доставки

Механизм уже встроен: если адаптер реализует `getDeliveryId`, ядро само проверяет повторы и
возвращает сохранённый ответ. Дополнительно ничего подключать не нужно. Ниже — как это работает
и что реализовать.

Платформа может повторить вебхук, если вовремя не получила подтверждение. Это повторная
доставка того же события, поэтому адаптеру нужен способ её распознать. А когда приложение
отправляет сообщение через API, оно отдельно проверяет, приняла ли платформа это сообщение.
Оба обмена могут завершиться ошибкой и требуют разной обработки.

#### Дедупликация повторных доставок

Представьте, что нажатие «В корзину» получено, но HTTP-ответ до платформы не дошёл.
Она может отправить то же обновление ещё раз. Чтобы приложение смогло распознать повтор,
реализуйте `getDeliveryId()` и верните идентификатор именно обновления. Идентификатор
пользователя здесь не подойдёт: у него может быть несколько разных нажатий подряд.

Как это работает:

1. Ядро проверяет подпись запроса.
2. Если адаптер вернул `getDeliveryId`, ядро ищет этот ID среди принятых.
3. Повтор получает сохранённый ответ; новый запрос выполняется как обычно.
4. Если подписи нет, ключом становится хэш тела, чтобы поддельный ID не заблокировал настоящий.

```ts
import { BasePlatformAdapter } from 'umbot/plugins';

abstract class MyAdapter extends BasePlatformAdapter {
    getDeliveryId(query: unknown): string | null {
        if (!query || typeof query !== 'object' || !('update_id' in query)) return null;
        return typeof query.update_id === 'number' ? String(query.update_id) : null;
    }
}
```

Стабильный идентификатор позволяет вернуть сохранённый ответ на повторную доставку.
Срок и объём этого хранения ограничены. Если тело ответа одноразовое и его нельзя
воспроизвести, для такого запроса верните `null`.
[Окно дедупликации](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/configuration#окно-дедупликации-доставок)
определяет, сколько обычных повторов сможет распознать один процесс.

**Границы.** Дедупликация даёт at-least-once, а не exactly-once: после сбоя процесса её записи
теряются. Встроенная реализация помнит доставки час (до 10 000 записей) и хранит ответ с
содержимым в бюджете `deliveryDedupResponseBytes` (16 МиБ по умолчанию, один ответ — до 64 КБ).
Ответ `200 ok` бюджет не занимает. Если ответ не помещается, ожидающий повтор получает `503`, а
следующая доставка обрабатывается заново. При внешнем провайдере (`bot.setCoordination`) ответ
хранит он; без него — встроенная реализация в пределах того же бюджета.

#### HTTP ingress

`handleIngress` нужен, когда проверку нельзя выполнить после разбора JSON: платформа присылает
GET-challenge, подпись считается по исходным байтам или тело приходит form-urlencoded. Тогда
адаптер получает сырой запрос и сам решает, что делать. Аргумент содержит метод, URL и исходные
байты, доступные в `request.rawBodyBuffer`.

- Верните `{ query }`, если вы распознали протокол, проверили запрос и извлекли тело для
  дальнейшей обработки. Фреймворк считает запрос проверенным и не вызывает `isCorrectQuery()`
  повторно.
- Верните `{ ack }`, если HTTP-ответ завершает запрос сразу, например при проверке адреса
  (challenge) или отказе в доступе. Поиск команды и дедупликация для этого результата пропускаются.
- Верните `null`, если это запрос другого протокола.

Например, если платформа подписывает исходный JSON, проверьте подпись до `JSON.parse()`:
пробелы и порядок ключей в повторно собранном JSON могут отличаться. В этом примере
адаптер обслуживает POST на `/echo-webhook` и получает непустой секрет из окружения
при создании. Запрос к этому адресу без подписи получит отказ, даже если его тело
похоже на обычное сообщение.

```ts
import type { IIngressRequest, IIngressResult } from 'umbot';
import { pUtils } from 'umbot/plugins';
import { EchoWebhookAdapter } from './EchoWebhookAdapter.js';

export class SignedEchoWebhookAdapter extends EchoWebhookAdapter {
    constructor(private readonly secret: string) {
        super();
        // Пустой секрет не позволит проверить подпись — падаем сразу.
        if (!secret) throw new Error('Задайте секрет вебхука');
    }

    override isSignatureSupported(): boolean {
        // Сообщаем ядру, что у платформы есть механизм подписи.
        return true;
    }

    override isSignatureCheckEnabled(): boolean {
        // И что проверка включена в текущей конфигурации.
        return true;
    }

    handleIngress(request: IIngressRequest): IIngressResult | null {
        // Обслуживаем только POST на /echo-webhook.
        if (request.url.split('?')[0] !== '/echo-webhook') return null;
        if (request.method !== 'POST') return { ack: { statusCode: 405 } };
        // Подпись считаем по исходным байтам до JSON.parse().
        if (
            !pUtils.verifyHmacSha256(
                this.secret,
                request.rawBodyBuffer,
                request.headers['x-signature'],
            )
        ) {
            return { ack: { statusCode: 401 } };
        }

        try {
            // Разбираем тело только после проверки подписи.
            const query: unknown = JSON.parse(request.rawBody);
            if (!query || typeof query !== 'object' || !this.isPlatformOnQuery(query)) {
                return { ack: { statusCode: 400 } };
            }
            return { query };
        } catch {
            return { ack: { statusCode: 400 } };
        }
    }

    override isCorrectQuery(): boolean {
        // Для этого протокола проверка возможна только по исходным байтам в handleIngress().
        return false;
    }
}
```

Сохраните класс рядом с `EchoWebhookAdapter.ts` в файле
`src/platforms/SignedEchoWebhookAdapter.ts`. При подключении к серверу зарегистрируйте
только подписанный адаптер и передайте ему секрет из окружения. До настройки сервера
можно проверить те же исходные байты через `webhookEvent()`. Создайте
`src/check-signed-webhook.ts`:

```ts
import { strict as assert } from 'node:assert';
import { createHmac } from 'node:crypto';
import { BotTest } from 'umbot/test';
import { SignedEchoWebhookAdapter } from './platforms/SignedEchoWebhookAdapter.js';

async function main(): Promise<void> {
    const secret = 'тестовый-секрет';
    const bot = new BotTest().use(new SignedEchoWebhookAdapter(secret));

    try {
        bot.addCommand('hello', ['привет'], (_, controller) => {
            controller.text = 'Подпись проверена.';
        });

        // Исходное тело: подпись считается именно по этой строке.
        const body =
            '{ "source": "echo_webhook", "userId": "42", "messageId": 1, "text": "привет" }';
        // Подписываем тело тем же секретом, что и адаптер.
        const signature = createHmac('sha256', secret).update(body).digest('hex');
        const options = { method: 'POST', url: '/echo-webhook' };
        const headers = { 'x-signature': signature };

        // Подлинный запрос должен пройти.
        const accepted = await bot.webhookEvent(body, headers, undefined, options);
        assert.equal(accepted.statusCode, 200);
        assert.deepEqual(accepted.body, { text: 'Подпись проверена.' });

        // Без подписи — 401.
        const missing = await bot.webhookEvent(body, {}, undefined, options);
        assert.equal(missing.statusCode, 401);

        // Изменённое тело с прежней подписью — 401.
        const modified = await bot.webhookEvent(
            body.replace('привет', 'ПРИВЕТ'),
            headers,
            undefined,
            options,
        );
        assert.equal(modified.statusCode, 401);
        console.log('Подлинный запрос принят, изменённый и неподписанный отклонены.');
    } finally {
        await bot.close();
    }
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
```

Выполните `npm run build`, затем `node dist/check-signed-webhook.js`. Изменённый запрос
проверяет важное свойство подписи: даже если приложение распознало бы оба варианта реплики
как команду «привет», подпись относится к исходному телу.

В рабочем приложении `webhookHandle()` получает HTTP-данные от сервера. Для
`webhookEvent()` передайте исходное тело и четвёртый аргумент `{ method, url }`,
как в проверке. Так тот же адаптер можно подключить к
[облачной функции](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/deployment#serverless).
Если платформа присылает URL-кодированную форму, после проверки подписи разберите её
через `pUtils.parseFormBody()`.

#### Раннее подтверждение и пакетная обработка

Обычный вебхук получает HTTP-ответ после обработки. Если платформа позволяет отправить
пользовательский ответ отдельным вызовом API, а вебхук нужно подтвердить быстрее, можно
сначала вернуть платформе подтверждение приёма. Если команда ещё выполняется, она продолжит
работу после отправки HTTP-ответа. Содержимое ответа пользователю в таком режиме отправляйте
через API платформы.

Без `ackEarly` платформа ждёт ответа после обработки. Если обработка занимает больше её
тайм-аута, платформа повторит запрос. С `{ when: 'now' }` подтверждение уходит сразу, а
обработка продолжается. Это уменьшает число повторов, но ответ пользователю нужно отправлять
через API.

В конце `setQueryData()`, после проверки полей, задайте
`controller.platformOptions.ackEarly = { when: 'now' }` для немедленного подтверждения.
С `{ when: 'deadline' }` обработка может закончиться обычным ответом. Если она не успеет,
сервер отправит подтверждение в пределах срока.
[Настройте этот срок](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/configuration#срок-http-подтверждения)
через `getAckDeadline()` или `webhookAckTimeout`.

Некоторые платформы объединяют несколько обновлений в одно HTTP-тело, например
`{ events: [{ update_id: 1 }, { update_id: 2 }] }`. Чтобы передать их обработчикам
по одному, реализуйте `splitDelivery()`. Фреймворк проверит подпись всего запроса до
разделения, а обновления обработает последовательно.

```ts
import type { ISplitDeliveryResult } from 'umbot';
import { BasePlatformAdapter } from 'umbot/plugins';

abstract class MyAdapter extends BasePlatformAdapter {
    splitDelivery(query: unknown): ISplitDeliveryResult | null {
        if (!query || typeof query !== 'object' || !('events' in query)) return null;
        return Array.isArray(query.events) ? { events: query.events } : null;
    }
}
```

HTTP-ответ у пакета один. По умолчанию он отправляется после обработки всех обновлений.
Если одно из них завершится временной ошибкой, приложение возвращает HTTP 500, чтобы платформа
могла повторить доставку. Если правила платформы требуют другого статуса отказа, задайте
его в `getRetryResponse()`. При повторе дедупликация работает по отдельным событиям.
Передавайте в `getDeliveryId()` идентификатор обновления, например `update_id`.

Если платформа требует подтвердить весь пакет сразу, добавьте `ack: { when: 'now' }`
в результат `splitDelivery()`. Настройки `ackEarly` отдельных событий на HTTP-ответ
пакета не влияют. После отправленного подтверждения конверта отказ уже не уходит: платформа
получила HTTP-ответ, и ошибка события видна только в логе — если отказ должен доходить
до платформы, подтверждение конверта не используйте.

Раннее подтверждение и разбиение пакетов работают в `webhookHandle()`. В
`webhookEvent()` одиночный запрос обрабатывается до возврата HTTP-ответа.
[Гарантии после подтверждения](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/performance-and-guarantees#раннее-подтверждение)
зависят от того, успело ли приложение завершить работу до остановки процесса.

#### Ошибки API

Отказ API — штатная ситуация, но ошибка внутри `getContent` может привести к повторной доставке вебхука или
отключению сервера платформой. Поэтому при отказе следует записать причину в лог и вернуть нейтральное тело, а
не бросать исключение.

Для единообразия логов используйте `getErrorMsg(error, path, url)` и `getErrorToken(platform, method)` из
`umbot/plugins`.

Если вызывающему коду нужна категория отказа, бросайте `BotPlatformError` из `editMessage` или
`deleteMessage` — ядро пробросит её без изменений.

```ts
import { AppContext, platformErrorFromRequest, Request } from 'umbot';

async function sendMessage(appContext: AppContext, url: string): Promise<unknown> {
    const res = await new Request(appContext).send(url);
    if (!res.status) {
        throw platformErrorFromRequest(res, { platform: 'my_platform', action: 'sendMessage' });
    }
    return res.data;
}
```

#### Лимиты и тайм-ауты

Некоторые платформы ограничивают число запросов в секунду и возвращают ошибку при превышении.
Укажите лимит в `limit` и подключите `rateLimiter()`: без middleware поле не действует.

```ts
import { Bot } from 'umbot';
import { rateLimiter } from 'umbot/middleware';

const bot = new Bot();
bot.use(rateLimiter());
```

`_timeLimitLog` полезен любой платформе с ограничением времени ответа. Для голосовых он
обязателен: если ответ не успеет, платформа его не воспроизведёт. Вызовите метод после
формирования ответа в `getContent`. Медленные ответы попадут в лог. Пороги
`WARNING_TIME_REQUEST` (2500 мс) и `MAX_TIME_REQUEST` (3900 мс) можно переопределить.

Если платформа ожидает ответ ограниченное время, верните этот срок из `getResponseTimeout()`. Ядро учтёт его
при ожидании предыдущего запроса пользователя.

### Дополнительные режимы

Эти возможности меняют способ работы адаптера и нужны не каждой платформе.

#### Long polling

Long polling — выбор платформы, а не обязанность адаптера. Реализуйте `getUpdates` (сигнатура
в `IBot`), **если ваша платформа забирает обновления сама** — Telegram `getUpdates`, VK Bots Long
Poll, MAX `GET /updates`: фреймворк увидит метод и запустит цикл (`PollingRunner` стартует только
при `typeof adapter.getUpdates === 'function'`). **Если платформа шлёт события на вебхук** (Алиса,
Маруся, SmartApp, Viber — только через вебхук, см. «Подключение платформ») — просто ничего не
делайте: метод необязателен прямо в контракте (`getUpdates?`), без него `PollingRunner` не
вызывает polling, и ничего не ломается. `getUpdates` в таком адаптере — лишний протокол, а не
недостающая фича. Один способ на платформу: вебхук и polling одновременно не используются.

Если запрос не завершается по `signal`, `bot.stopPolling()` и `bot.close()` будут ждать окончания долгого
запроса.

```ts
import { Request } from 'umbot';
import { BasePlatformAdapter } from 'umbot/plugins';

abstract class MyAdapter extends BasePlatformAdapter {
    #offset = 0;

    async getUpdates(signal: AbortSignal): Promise<unknown[] | null> {
        if (!this.appContext) return null;

        const request = new Request(this.appContext);
        // Дольше, чем платформа держит запрос (например, 25 с): дефолт 2 с оборвёт long polling.
        request.maxTimeQuery = 35_000;
        request.signal = signal;
        const res = await request.send<{ id: number }[]>(
            `https://api.example.com/updates?offset=${this.#offset}&timeout=25`,
        );

        if (!res.status || !res.data) {
            throw new Error(`HTTP ${res.httpStatus ?? 'нет ответа'}`);
        }
        const updates = res.data;
        const last = updates.at(-1);
        if (last) {
            this.#offset = last.id + 1;
        }
        return updates;
    }
}
```

Позицию чтения (`offset`, `marker`, `ts`) храните в адаптере. Временную ошибку следует бросать исключением —
ядро повторит вызов. Если polling невозможен (неверный токен, конфликт с вебхуком), запишите причину в лог и
верните `null` — ядро остановит цикл.

#### Опции адаптера

Опции передаются адаптеру при подключении и позволяют менять его поведение без изменения кода. Если опция
содержит опечатку, она будет проигнорирована, и адаптер будет работать не так, как ожидалось. Поэтому
`BasePlatformAdapter` сверяет переданные ключи со списком известных и предупреждает о неизвестных.

```ts
import { BasePlatformAdapter } from 'umbot/plugins';

abstract class MyAdapter extends BasePlatformAdapter {
    protected _knownPlatformOptions: readonly string[] = ['my_option'];
}
```

Общая опция `send_rate_limit` учитывается базовым классом и не требует добавления в список.

#### Локальное состояние

Некоторые платформы хранят состояние диалога на своей стороне. Это уменьшает число обращений к базе данных.

Для поддержки реализуются три метода: `isLocalStorage` сообщает, поддерживает ли платформа локальное хранилище;
`getLocalStorage` возвращает состояние из запроса; `setLocalStorage` сохраняет состояние на стороне платформы.

В `setQueryData` укажите поле ответа, в которое нужно поместить состояние:
`controller.platformOptions.stateName`. В примере `MyPlatformApi` — клиент API вашей платформы.

```ts
import { BasePlatformAdapter } from 'umbot/plugins';
import { BotController } from 'umbot';

abstract class MyAdapter extends BasePlatformAdapter {
    isLocalStorage(controller: BotController): boolean {
        return controller.state !== null;
    }

    getLocalStorage<TStorageResult = unknown>(controller: BotController): TStorageResult {
        return controller.state as TStorageResult;
    }

    async setLocalStorage(data: unknown, controller: BotController): Promise<void> {
        // Если платформа не сохраняет состояние через ответ, отправьте его в API.
        await new MyPlatformApi(controller.appContext).saveState(controller.userId, data);
    }
}
```

#### Диагностика

Для отладки платформенных ошибок адаптер может передавать данные в систему диагностики. При включённой
диагностике контекст доступен как `controller.diagnostics`. Метод `reportError(stage, error)` сообщает об
ошибке без сериализации пользовательского payload. `checkSendResult` отмечает успешную отправку в
`platformOptions.responseSent`.

```ts
import { BasePlatformAdapter } from 'umbot/plugins';
import { BotController } from 'umbot';

abstract class MyAdapter extends BasePlatformAdapter {
    setQueryData(query: unknown, controller: BotController): boolean {
        try {
            // Разбор запроса.
            return true;
        } catch (error) {
            controller.diagnostics?.reportError('parse', error);
            return false;
        }
    }
}
```

#### Запрос оценки

Некоторые платформы используют для оценки приложения отдельный формат, отличный от обычного ответа. Для него
переопределяется `getRatingContext`. Если метод не переопределён, используется `getContent`; это допустимо,
если формат платформы совпадает.

```ts
import { BasePlatformAdapter } from 'umbot/plugins';
import { BotController } from 'umbot';

abstract class MyAdapter extends BasePlatformAdapter {
    getRatingContext(controller: BotController): Promise<object> {
        return Promise.resolve({
            messageName: 'CALL_RATING',
            payload: { text: controller.text },
        });
    }
}
```

## Проверка и публикация

`runAdapterConformance()` проверяет контракт адаптера на наборе сценариев: распознавание,
подпись, группы, повторы, batch. Это быстрее, чем вручную отправлять запросы на реальную
платформу, и показывает, какие сценарии адаптер не поддерживает. Для `EchoWebhookAdapter`
сохраните пример в `src/check-adapter-contract.ts`.

```ts
import { strict as assert } from 'node:assert';
import { runAdapterConformance } from 'umbot/test';
import { EchoWebhookAdapter } from './platforms/EchoWebhookAdapter.js';

async function main(): Promise<void> {
    const createAdapter = () => new EchoWebhookAdapter();
    const adapter = createAdapter();
    const report = await runAdapterConformance({
        adapter,
        createAdapter,
        fixtures: {
            text: { body: JSON.stringify(adapter.getQueryExample('привет', '42', 1, {})) },
        },
        scenarios: ['platform-detection', 'private-text'],
    });

    assert.deepEqual(report.failed, []);
    assert.deepEqual(report.skipped, []);
    console.log('Проверены распознавание платформы и текстовый вебхук.');
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
```

После сборки выполните `node dist/check-adapter-contract.js`. Для своего адаптера замените
учебную фикстуру реальным обезличенным запросом. Добавьте фикстуры подписи, группы и служебного
события, если их поддерживает протокол. Для сетевых вызовов клиента используйте заглушки.
Полный список сценариев приведён в [руководстве по тестированию](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/testing#conformance-kit-внешнего-адаптера-32).

Затем отправьте платформе тестовый запрос и проверьте результат у пользователя.
Для адаптера с отдельной отправкой через API проверьте и HTTP-статус вебхука, и
фактическую доставку сообщения. Перед публикацией пакета повторите проверку
с адаптером, импортированным из установленного пакета.

## Готовые адаптеры

При формировании карточки `AlisaCard.alisaCardButton(buttons)` возвращает первую кнопку или `null`. Аналогично работают `AlisaButton.buttonProcessing(buttons, true)` и `MarusiaButton.buttonProcessing(buttons, true)`. При отсутствии кнопки пропустите поле `button` в ответе.

У `TelegramCard.getImageInDB` и `TelegramSound.getSoundInDB` последний параметр `sendCached` по умолчанию равен `true`. Для предзагрузки передайте `false`, чтобы вернуть известный `file_id` без повторной отправки.

Для повторного использования загруженного аудио MAX вызовите `await MaxSound.getSoundInDB(controller, path)` из `umbot/plugins`. Метод возвращает токен вложения из кэша либо загружает файл и возвращает токен. При неудачной загрузке результат равен `null`.

В таблице перечислены встроенные адаптеры и их ключевые особенности. На их примере можно сверить поведение
своего адаптера.

| Платформа | Способ ответа | Подпись                           | Long polling   |
| --------- | ------------- | --------------------------------- | -------------- |
| Алиса     | тело вебхука  | нет                               | —              |
| SmartApp  | тело вебхука  | нет                               | —              |
| Маруся    | тело вебхука  | opt-in HMAC                       | —              |
| Telegram  | через API     | `x-telegram-bot-api-secret-token` | `getUpdates`   |
| VK        | через API     | `secret_key` в теле               | Bots Long Poll |
| MAX       | через API     | `x-max-bot-api-secret`            | `GET /updates` |
| Viber     | через API     | `x-viber-content-signature`       | —              |

Встроенные и сторонние адаптеры перечислены в
[реестре экосистемы](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/ecosystem).

## Рекомендации

Перед подключением к рабочему вебхуку пройдите сценарии в том же порядке, что и запрос.

1. Отправьте одно обычное сообщение и одно сообщение из группы. Проверьте, что
   `userId` соответствует автору, `chatId` — адресу ответа, а диалоги не смешиваются.
2. Для каждой добавленной возможности проверьте полный цикл. Например, нажмите кнопку,
   которую приложение только что отрисовало, и убедитесь, что вызвалось нужное действие.
3. Проверьте отказ при неверной подписи и повтор исправного запроса с тем же
   идентификатором доставки. В журнале оставляйте результат проверки и идентификатор
   запроса. Токены и секреты в журнал не передавайте.
4. Замерьте время готового ответа. Если его формирование упирается в API, ограничьте
   ожидание сетевых вызовов. Лимит входящих запросов задаётся отдельно через `limit`
   и `rateLimiter()`, а темп рассылок — через `sendLimit`.
5. Стройте адреса API из значений payload через `pUtils.encodePathSegment()`: он кодирует
   сегмент и отклоняет `.`/`..` и разделители, иначе URL-парсер уведёт запрос в соседний endpoint.

## Справочник опциональных методов

В таблице перечислены опциональные методы, их поведение по умолчанию и ситуации, в которых их переопределяют.

| Метод                                                           | По умолчанию                                                                    | Когда переопределяют                               |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------- | -------------------------------------------------- |
| `isVoice`                                                       | `true`                                                                          | Чат-платформа — `false`                            |
| `supportedEvents`                                               | `['message']`                                                                   | Адаптер выставляет события кроме текста            |
| `_knownPlatformOptions`                                         | не задан                                                                        | У адаптера есть опции конструктора                 |
| `getAttachments(controller)`                                    | нет                                                                             | Платформа присылает файлы                          |
| `createApi(controller)`                                         | `null`                                                                          | Платформа умеет отправлять через API               |
| `signatureName` + `isCorrectQuery`                              | HMAC по токену и заголовку                                                      | Вебхук подписан                                    |
| `isSignatureCheckEnabled` / `isSignatureSupported`              | `checkEnabled` — токен и заголовок; `supported` — заголовок или переопределение | Подпись не по HMAC-заголовку                       |
| `getDeliveryId(query)`                                          | не задан — дедупликации нет                                                     | Платформа повторяет доставку и даёт ID события     |
| `getResponseTimeout()`                                          | `null`                                                                          | Ответ телом вебхука и есть дедлайн                 |
| `getAckDeadline()`                                              | `null`                                                                          | Нужен ранний ack                                   |
| `handleIngress(request)`                                        | не задан                                                                        | Своя проверка HTTP-запроса                         |
| `splitDelivery(query)`                                          | не задан                                                                        | Вебхук приходит пакетом событий                    |
| `getRetryResponse()`                                            | `500`                                                                           | Свой HTTP-ответ при ошибке пакета                  |
| `getUpdates(signal)`                                            | не задан — polling недоступен                                                   | Платформа умеет long polling                       |
| `limit`                                                         | `null`                                                                          | Есть лимит запросов; нужен `rateLimiter`           |
| `isLocalStorage` / `getLocalStorage` / `setLocalStorage`        | `false` / `null` / пусто                                                        | Платформа хранит состояние диалога                 |
| `getQueryExample(...)`                                          | заглушка                                                                        | Тестирование через `BotTest.simulate()`            |
| `getRatingContext(controller)`                                  | вызывает `getContent`                                                           | Специальный формат запроса оценки                  |
| `send(userId, controllerOrText)`                                | через `getContent`                                                              | Проактивные сообщения                              |
| `sendLimit`                                                     | `null`                                                                          | Нужно ограничить темп рассылки                     |
| `getSentMessageId(result)` / `getSentMessageRef(result, dest)`  | не задан                                                                        | Платформа возвращает id сообщения / резолвит адрес |
| `editMessage(ref, controller, outcome?)` / `deleteMessage(ref)` | `BotUnsupportedError`                                                           | Платформа умеет редактировать/удалять              |
| `getMessageTextLimit()`                                         | не задан — текст не делится                                                     | Платформа сообщает безопасный лимит текста         |
| `sendTyping(controller)`                                        | `false`                                                                         | Есть индикатор «печатает»                          |
| `sendEphemeral(userId, controllerOrText)`                       | нет — `bot.ephemeral()` бросает ошибку                                          | Платформа умеет скрытые сообщения                  |
| `getBusyResponse()`                                             | `'ok'`                                                                          | Нужен свой ответ при перегрузке                    |
| `soundProcessing(controller)`                                   | пусто                                                                           | Нужна дополнительная обработка озвучки             |
| `init(appContext)`                                              | регистрация в `appContext.platforms`                                            | Обычно не переопределяется                         |
