# Создание адаптера базы данных

Когда бот ведёт счёт игры, обработчик записывает очки в `controller.userData`. При
следующей реплике боту нужно прочитать сохранённый результат. Адаптер БД связывает код
бота с хранилищем, где лежит эта запись: он получает имя таблицы, условия поиска и
значения полей, преобразует их в запросы драйвера и возвращает результат в формате umbot.
Без адаптера `userData` остаётся в памяти процесса: после перезапуска счёт пропадёт, а
второй экземпляр приложения не увидит записи первого. Если готовый адаптер поддерживает
вашу базу, его достаточно подключить через `bot.use()`. Собственный адаптер нужен для
другого хранилища или драйвера.

Сначала подключим заготовку и проверим, как бот сохраняет счётчик между запросами. Затем
разберём, как заменить операции в памяти вызовами настоящей базы.

## Содержание

- [Проверка заготовки через бота](#проверка-заготовки-через-бота)
- [Контракт адаптера](#контракт-адаптера)
- [Подготовка таблиц и схемы](#подготовка-таблиц-и-схемы)
- [Пример чтения записи](#пример-чтения-записи)
- [Что модель передаёт](#что-модель-передаёт)
- [Что вернуть на чтение](#что-вернуть-на-чтение)
- [Как сохранять изменения](#как-сохранять-изменения)
- [Правила модели](#правила-модели)
- [Соберём адаптер целиком](#соберём-адаптер-целиком)
- [Соединение и произвольные запросы](#соединение-и-произвольные-запросы)
- [Проверка и публикация](#проверка-и-публикация)
- [Готовые адаптеры](#готовые-адаптеры)
- [Рекомендации](#рекомендации)
- [Справочник методов](#справочник-методов)

## Проверка заготовки через бота

В корне TypeScript-проекта с umbot создайте адаптер и запустите его тесты. Если проект
создан через CLI umbot, используйте Node.js 24 или новее: это требование сгенерированного
проекта.

```bash
npx umbot add db Catalog
npm run build
node --test dist/db/CatalogDbAdapter.test.js
```

CLI создаст `src/db/CatalogDbAdapter.ts` и `src/db/CatalogDbAdapter.test.ts`. Заготовка
хранит записи в памяти процесса, поэтому для первой проверки сервер БД не нужен. Тесты
проверяют не синтаксис, а поведение, которого ждёт фреймворк: чтение и запись, разделение
одного `userId` по платформам, слияние при обновлении, отказ при занятом ключе, пустую
выборку и повторный `ensureSchema`. Пока тесты зелёные, адаптер отвечает правильно.
Места, которые нужно заменить для своей базы, отмечены в каркасе `TODO`.

Теперь подключите заготовку к боту. Сохраните пример в `src/check-db.ts`. `AlisaAdapter`
здесь нужен как платформа без токена: `BotTest` собирает её запрос сам. `simulate()`
проводит реплику через адаптер, а `withDetails: true` возвращает текст ответа вместе с
деталями. Первая команда запишет счёт в `controller.userData`, повторный запрос прочитает
его, а запрос от другого пользователя начнёт новый счёт.

```ts
import { strict as assert } from 'node:assert';
import { AlisaAdapter } from 'umbot/plugins';
import { BotTest } from 'umbot/test';
import { CatalogDbAdapter } from './db/CatalogDbAdapter.js';

async function main(): Promise<void> {
    const bot = new BotTest().use(new AlisaAdapter()).use(new CatalogDbAdapter());

    try {
        bot.addCommand('count', ['счёт'], (_, controller) => {
            const previous = controller.userData.count;
            const count = (typeof previous === 'number' ? previous : 0) + 1;
            controller.userData.count = count;
            controller.text = `Счёт: ${count}`;
        });

        const say = async (userId: string) => {
            const reply = await bot.simulate('счёт', {
                platform: 'alisa',
                userId,
                withDetails: true,
            });
            return reply.text;
        };

        assert.equal(await say('first-user'), 'Счёт: 1');
        assert.equal(await say('first-user'), 'Счёт: 2');
        assert.equal(await say('second-user'), 'Счёт: 1');
        console.log('Состояние сохраняется и разделяется по пользователям.');
    } finally {
        await bot.close();
    }
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
```

Выполните `npm run build`, затем `node dist/check-db.js`. У первого пользователя счёт
вырастет до двух, у второго начнётся с единицы. Если оба ответа первого пользователя
возвращают единицу, адаптер не нашёл сохранённую запись: проверьте, что он подключён
через `bot.use()` и ищет строку по тому же ключу, под которым сохранил. Если счёт
оказался общим для двух пользователей, адаптер потерял составной ключ и ищет запись
только по `userId`.

Сценарий работает на памяти процесса. Чтобы повторить его на настоящей базе, нужны
соединение, таблицы и операции драйвера. Начнём с операций, которые вызывает фреймворк.

## Контракт адаптера

`BaseDbAdapter` из `umbot/plugins` уже реализует `selectOne()` (чтение одной записи) и
`save()`: при `isNew=true` сразу вставляет запись, перенося ключ из `query` в `data` (если
вставка отклонена занятым ключом — повторяет update); иначе читает запись и обновляет её.
Также базовый класс берёт на себя жизненный цикл подключения.
Адаптеру остаётся пять методов. Они могут быть синхронными или
асинхронными: базовый класс дождётся промиса, если метод его вернул. Публичные `select`,
`insert`, `update` и `remove` вызывают методы с подчёркиванием, поэтому переопределяются
именно они.

`_select` читает записи. Модель передаёт запрос `IQuery` — таблицу, условие `where` и флаг
`isOne`; адаптер возвращает `IModelRes` — найденные строки, пустую выборку или ошибку.
Форматы обоих объектов разобраны ниже.

`_insert`, `_update` и `_remove` изменяют данные и возвращают `boolean`: `true`, если
запрос выполнен, `false` при сбое. `_insert` возвращает `false` ещё и тогда, когда ключ
уже занят.

`isConnected` сообщает, живо ли соединение. Ядро перед каждым запросом его не вызывает:
метод нужен приложению и самому адаптеру для проверки перед фоновой операцией.

Точные сигнатуры собраны в [справочнике методов](#справочник-методов).

У методов подключения уже есть реализации по умолчанию: `connect()` возвращает `true`,
`destroy()` и `close()` ничего не делают. Если драйвер открывает соединение или пул,
переопределите `connect()` и создайте его там, а в `destroy()` закройте. `destroy()`
вызывается при замене адаптера и при остановке бота, поэтому повторный вызов должен быть
безопасен. В приложении активен только один адаптер БД: `bot.use()` второго вызывает
`destroy()` у предыдущего. `close(tableName)` нужен, только если ресурсы освобождаются для
конкретной таблицы.

При замене адаптера или `clearUse()` контекст сразу отключает прежнюю регистрацию.
Если подключение ещё идёт, бот ждёт его завершения перед освобождением ресурсов.
Результат снятого адаптера не активирует базу повторно. `await bot.close()` дожидается
и тех адаптеров, которые заменили до остановки бота. Возвращайте из `destroy()` промис
полного закрытия клиента или пула.

Запрос привязан к регистрации БД, даже если вы повторно подключаете тот же экземпляр адаптера.
При смене регистрации во время чтения бот отбрасывает запоздавший результат и пропускает
сохранение `userData`. Если БД сменилась после чтения, бот отклоняет запись и сообщает об ошибке
через лог и `afterSave`. Операции, уже переданные драйверу, могут завершиться в прежней базе.

Если адаптер реализует `IDatabaseAdapter` напрямую, назначайте в `init()` новый объект
`appContext.database = { adapter: this, databaseInfo: {} }`. Ресурсы храните в самом
адаптере. К моменту вызова `destroy()` в контексте уже может быть другая БД.

Успешное подключение даёт доступ к базе. Для первой записи также нужна таблица или
другое место, где драйвер сохранит данные.

## Подготовка таблиц и схемы

### Какие таблицы нужны

Состояние пользователя хранится в `UsersData`, а идентификаторы загруженных изображений,
звуков и документов — в `ImageTokens`, `SoundTokens` и `DocumentTokens`. В MongoDB
коллекция появляется при первой записи. `FileAdapter` при закрытии может создать файл и для таблицы, которую только читали. В PostgreSQL, MySQL,
SQLite и YDB таблица должна существовать до записи.

Схема базы описывает, как устроены эти таблицы: какие в них колонки, что служит ключом
записи и по каким полям нужны индексы. umbot передаёт адаптеру желаемую структуру в виде
объектов `IDbTableSchema`. Описания встроенных таблиц находятся в `DB_TABLES_SCHEMA` из
`umbot`, а описания таблиц приложения передаются в
[`appConfig.dbTables`](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/recipes#рецепт-18-свои-таблицы-приложения).

```ts
import type { IDbTableSchema } from 'umbot';

// Таблица приложения: фреймворк передаст её в ensureSchema после встроенных.
const notesTable: IDbTableSchema = {
    tableName: 'Notes',
    primaryKeyName: 'id',
    uniqueKeys: [], // ключ один — id
    fields: {
        id: { type: 'string', maxLength: 32 },
        data: { type: 'text' }, // длинный текст без ограничения длины
    },
    indexes: [], // поиск идёт по ключу, отдельный индекс не нужен
};
```

### Подготовка схемы

Адаптер применяет эти описания в `ensureSchema(tables)`. Фреймворк вызывает метод сам,
после успешного `connect()` и до первой операции с данными. Обычно это происходит при
первом запросе к боту. Если нужно проверить подключение до прихода трафика, вызовите
`bot.connect()` явно: подготовка схемы выполнится тем же путём, что и на первом запросе.

При сбое подготовки верните `false` или бросьте исключение. Фреймворк запишет ошибку в
журнал и продолжит работу. Поэтому подключение без готовой схемы не гарантирует, что
таблица существует: ошибка проявится на первой операции.

Для базы со схемой реализуйте создание недостающих таблиц и колонок, а для новых таблиц —
и индексов. Переименование, удаление и смену типа или ключа вынесите в миграцию:
`ensureSchema()` выполняется автоматически при каждом подключении, без участия человека.

Если метод вызвали с частью таблиц, сохраните настройки остальных — иначе частичный вызов
сбросит их индексы и TTL-политики.

Скелет метода для базы со схемой: `hasTable`, `createTable` и `addMissingColumns` — ваши
вызовы драйвера, а `abstract` нужен только для проверки фрагмента.

```ts
import type { IDbTableSchema } from 'umbot';
import { BaseDbAdapter } from 'umbot/plugins';

abstract class MyDbAdapter extends BaseDbAdapter {
    protected abstract hasTable(tableName: string): Promise<boolean>;
    protected abstract createTable(table: IDbTableSchema): Promise<void>;
    protected abstract addMissingColumns(table: IDbTableSchema): Promise<void>;

    async ensureSchema(tables: readonly IDbTableSchema[]): Promise<boolean> {
        for (const table of tables) {
            if (await this.hasTable(table.tableName)) {
                // Существующую таблицу только дополняем колонками: ключи и типы
                // меняет миграция, а новый индекс может заблокировать запись.
                await this.addMissingColumns(table);
                continue;
            }
            // Новую таблицу создаём вместе с ключом и индексами.
            await this.createTable(table);
        }
        return true;
    }
}
```

В MongoDB через этот метод создаются индексы, в том числе по сроку хранения `table.ttl`.
`FileAdapter` удаляет просроченные строки при чтении и вставке.

Пример для PostgreSQL и правила на случай одновременного запуска нескольких экземпляров
есть в
[спецификации внешних адаптеров](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/external-db-adapter-spec#подготовка-схемы-ensureschema).
Готовую реализацию для вашей базы можно поискать в
[реестре экосистемы](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/ecosystem). Если вы
меняете структуру уже работающего приложения, начните с рецепта
[«Обновление схемы базы данных»](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/recipes#рецепт-25-обновление-схемы-базы-данных).

Таблицы готовы. Первая операция, которую выполняет ядро на новом запросе, — чтение
`userData`. С неё и начнём.

## Пример чтения записи

Соберём требования к `_select` в одном методе. Он показывает, как отличить пустую
выборку от ошибки базы. `readRows` реализует ваш адаптер через драйвер: передайте ей
полный фильтр `where` и ограничьте выборку одной записью для `isOne`.

```ts
import type { IModelRes, IQuery, IQueryData } from 'umbot';
import { BaseDbAdapter } from 'umbot/plugins';

abstract class MyDbAdapter extends BaseDbAdapter {
    protected abstract readRows(
        table: string,
        filter: IQueryData | null,
        limit?: number,
    ): Promise<IQueryData[]>;

    public async _select(
        { tableName }: IQuery,
        where: IQueryData | null,
        isOne: boolean,
    ): Promise<IModelRes> {
        try {
            const rows = await this.readRows(tableName, where, isOne ? 1 : undefined);
            if (rows.length === 0) {
                // Пустая выборка — не ошибка: selectOne() вернёт status: false, и save() выберет insert.
                return { status: false };
            }
            return { status: true, data: isOne ? rows[0] : rows };
        } catch {
            // error отличает сбой базы от «записи нет»: без него ядро
            // примет сбой за нового пользователя и попытается записать его данные.
            return { status: false, error: 'Не удалось прочитать данные' };
        }
    }
}
```

`readRows` реализует вызовы драйвера. Обратите внимание на три вещи. `where` — условие
текущего запроса; `selectData.query` не всегда заполнен, поэтому в `_select`
ориентируйтесь на `where`. Условие уходит в драйвер целиком, а не только по первичному
ключу: иначе составной ключ и дополнительные условия перестанут работать. `isOne`
ограничивает выборку одной записью, но не заменяет фильтр.

Метод получил `IQuery` и вернул `IModelRes`. В примере использованы только `tableName`,
`where` и `isOne`; остальные поля запроса нужны записи. Разберём оба формата.

## Что модель передаёт

На чтение модель передаёт `IQuery` с таблицей, первичным ключом и условием. На запись в
нём появляются значения. В примере модель `UsersData` обновляет запись пользователя
Telegram после очередной партии: счёт из начала статьи хранится в поле `data` как JSON.

```ts
import type { IQuery } from 'umbot';

const query: IQuery = {
    tableName: 'UsersData', // где хранится запись
    primaryKeyName: 'userId', // ключ, по которому ищем строку
    query: { userId: '42', platform: 'telegram' }, // полный ключ записи, а не только userId
    uniqueKeys: ['platform'], // без platform Telegram 42 и VK 42 смешаются
    data: { data: '{"count":1}' }, // колонка UsersData.data: сюда сохраняется счёт
    // Ограничения полей модели.
    rules: [
        { name: ['userId'], type: 'string', max: 250 },
        { name: ['meta', 'data'], type: 'text' },
        { name: ['platform'], type: 'string' },
    ],
};
```

`tableName` выбирает таблицу, `query` отбирает строки, `data` содержит значения для
записи. При чтении одной записи модель оставляет `data: null`; явная вставка `add()`
передаёт `query: null`. У `save(true)` путь другой: ключ уже в `query`, и базовый `save()`
переносит его в `data` перед вставкой.

В `UsersData` поле `userId` хранит ключ разговора: `'42'` в примере — личный диалог, для группы
или темы там будет `userId_chatId[_threadId]`. Запрос по человеческому `ctx.userId` найдёт только
личную запись.

**`uniqueKeys` — составной ключ.** Если значение первичного ключа уникально только в паре
с другими полями, модель передаёт эти поля в `uniqueKeys` и добавляет их в `query` для
select/update/remove. Так устроена `UsersData`: `userId` уникален в пределах платформы
(пользователь Telegram 42 и пользователь VK 42 — разные люди), поэтому запрос выглядит
как `{ userId: '42', platform: 'telegram' }`, а `uniqueKeys: ['platform']`.

Адаптер, который фильтрует по всем полям `query` (SQL `WHERE`, фильтр MongoDB),
поддерживает это без изменений. Адаптер, который ищет запись только по `primaryKeyName`
(например, по ключу объекта, как `FileAdapter`), обязан учитывать и поля `uniqueKeys` —
иначе записи разных пользователей сольются. `FileAdapter` хранит такие строки под ключом
`<platform>:<userId>` и переносит строки прежнего формата (ключ — `userId`) при
обращении по полному составному ключу.

Для `update` и `remove` передавайте первичный ключ и все поля из `uniqueKeys` в `query`.
Если в запросе отсутствуют поля `uniqueKeys`, `FileAdapter` берёт поля составного ключа
из `ensureSchema` для вставки, выборки, обновления и удаления. Явные поля `uniqueKeys`
в запросе имеют приоритет.
С неполным ключом `FileAdapter` разрешает запись только для строки, которая хранится под
своим первичным ключом. Например, `{ userId: '42' }` может изменить старую строку под ключом
`42`. Если такой строки нет, `update` и `remove` возвращают `false`. `select` по неполному
ключу по-прежнему ищет совпадения перебором.
Для ID с `:` адаптер сверяет ID внутри строки, если он там есть. Это позволяет отличить
составной ключ на диске от обычного ID с двоеточием. Строка старого формата может содержать
ID только в ключе JSON.

При обращении к строке по первичному ключу JSON значения `0` и `'0'` адресуют одну запись.
Если в фильтре есть другие поля, значения всех переданных полей, включая первичный ключ,
должны совпасть и по типу.

### Условия поиска (IQueryData)

`query` и `data` — объекты `IQueryData`, но требования к ним разные. На чтение `query`
обычно содержит равенства; на запись `data` — новые значения. Если приложению нужны
условия вроде «больше указанной суммы», адаптер может принимать объекты с операторами.

```ts
import type { IQueryData } from 'umbot';

// Простое условие: все поля должны совпасть.
const equality: IQueryData = {
    userId: '123',
    platform: 'alisa',
};

// Условие с оператором: адаптер сам переводит его в SQL `age > 18` или передаёт Mongo как `$gt`.
const withOperator: IQueryData = {
    age: { $gt: 18 },
    status: 'active',
};
```

Фреймворк передаёт условие драйверу как есть и не навязывает диалект: адаптер сам решает,
как трактовать `$gt`, `$in` и другие операторы. Опишите в README, какие операторы
поддерживает ваш драйвер. Рекомендуемый минимум — `$gt`, `$gte`, `$lt`, `$lte`, `$ne`,
`$in`.

Условие описывает, что искать. Дальше — что адаптер возвращает при чтении.

## Что вернуть на чтение

`_select` возвращает `IModelRes`: найденные записи, пустую выборку или ошибку.

```ts
import type { IModelRes } from 'umbot';

// Успех: isOne — сама запись, иначе массив.
const foundOne: IModelRes = {
    status: true,
    data: { userId: '123', platform: 'telegram' },
};
const foundMany: IModelRes = {
    status: true,
    data: [{ userId: '123' }, { userId: '456' }],
};

// Запись не найдена (пустая выборка) — тоже status: false, но без error.
const notFound: IModelRes = {
    status: false,
};

// Ошибка (сбой подключения, синтаксическая ошибка и т.д.).
const failed: IModelRes = {
    status: false,
    error: 'Connection timeout',
};
```

`status: true` возвращайте только когда данные реально есть. Для `selectOne()` (одна запись)
отсутствие результата — это `{ status: false }` без `error`. Базовый `save()` обновляет
найденную запись или пробует вставку при пустой выборке. Если `selectOne()` вернул `error`,
`save()` возвращает `false` без вставки или обновления.

Если `data` найденной записи пользователя не удаётся прочитать как объект, бот обрабатывает запрос с пустым `userData` и пропускает запись в БД. Исправьте повреждённую запись в хранилище.
Возвращайте `false` при отказе записи. В этом случае хук `afterSave` получает `outcome: 'error'`.

Для выборки списка (`isOne: false`) единого правила нет: `FileAdapter` на фильтр без совпадений
возвращает `{ status: false }` (пустая таблица без условия — `{ status: true, data: [] }`),
а `MongoAdapter` — `{ status: true, data: [] }`: пустой список для него успешный ответ базы.
Свой адаптер может выбрать любую
семантику, но должен придерживаться её во всех вызовах; `Model.save()` вызывает `selectOne()`
и на список не опирается.

Не путайте «не найдено» с ошибкой: при сбое обязательно заполняйте `error`. Ядро по нему
понимает, что данные пользователя не загрузились: запрос обрабатывается с пустыми
`userData`, но они не сохраняются. Без `error` сбой выглядит как «пользователь новый», и
ядро попытается записать для него новую запись поверх существующих данных.

`FileAdapter` считает отсутствующий файл пустой таблицей. Если файл недоступен или его
JSON не является объектом с записями, выборка возвращает `error`, а вставка, обновление
и удаление возвращают `false`. Адаптер оставляет исходный файл без изменений и повторяет
чтение при следующей операции с таблицей. Остальные таблицы продолжают работать.

Строка FileAdapter должна сериализоваться в JSON-объект. Если у переданной строки есть
`toJSON()`, адаптер проверяет его результат до изменения таблицы. При отложенной записи
проверяется и снимок таблицы. Некорректный снимок отклоняется с ошибкой в логах, исходный
файл сохраняется. Переопределённый `AppContext.saveFileData` отвечает за формат своей записи.

## Как сохранять изменения

Запись устроена сложнее чтения: модель присылает полный набор полей, а обновлять нужно только
определённые и не затирать существующие значения `undefined`. Здесь легко затереть
сохранённое или затронуть чужую строку.
Правила частичного обновления и проверки ключа общие для адаптеров. Различия в приведении типов описаны ниже.

```ts
import type { IQuery, IQueryData } from 'umbot';
import { BaseDbAdapter } from 'umbot/plugins';

abstract class MyDbAdapter extends BaseDbAdapter {
    /** Вставляет строку и отличает занятый ключ от остальных ошибок. */
    protected abstract insertRow(request: IQuery): Promise<'inserted' | 'conflict' | 'failed'>;

    /** Обновляет только переданные поля строк таблицы, совпавших с filter. */
    protected abstract updateRows(
        table: string,
        filter: IQueryData,
        changes: IQueryData,
    ): Promise<void>;

    /** Удаляет строки таблицы, совпавшие с filter. */
    protected abstract deleteRows(table: string, filter: IQueryData): Promise<void>;

    async _insert(request: IQuery): Promise<boolean> {
        if (!request.data) return this.insertFailed(request);
        try {
            // false при занятом ключе: вставка не должна перезаписывать чужую запись.
            const result = await this.insertRow(request);
            return result === 'failed' ? this.insertFailed(request) : result === 'inserted';
        } catch {
            return this.insertFailed(request);
        }
    }

    async _update(request: IQuery): Promise<boolean> {
        const { tableName, query, data } = request;
        if (!query || !data) return false;
        const keyFields = new Set([String(request.primaryKeyName), ...(request.uniqueKeys ?? [])]);
        // Ключевые поля приходят и в data: менять их не нужно, а некоторые базы запрещают.
        // undefined — незаданное поле модели: в SET оно не попадает.
        const changes = Object.fromEntries(
            Object.entries(data).filter(
                ([field, value]) => value !== undefined && !keyFields.has(field),
            ),
        );
        // Нечего менять: UPDATE с пустым SET сломал бы запрос.
        if (Object.keys(changes).length === 0) return true;
        try {
            // query уходит целиком: ключ и дополнительные поля условия.
            await this.updateRows(tableName, query, changes);
            return true;
        } catch {
            return false;
        }
    }

    async _remove({ tableName, query }: IQuery): Promise<boolean> {
        if (!query) return false;
        try {
            // Условие — полный фильтр, как в _update.
            await this.deleteRows(tableName, query);
            return true;
        } catch {
            return false;
        }
    }
}
```

Все три операции возвращают `true`, если запрос выполнен, и `false` при сбое. У `_insert`
есть ещё один случай `false` — занятый ключ. Отсутствие совпавших строк — не ошибка:
удалять или обновлять нечего, но запрос выполнен.

Перед `_insert` базовый `save()` добавляет в `data` поля условия, поэтому ключ уже есть в
строке: его можно собрать по `primaryKeyName` и `uniqueKeys`.

Разберём правила, без которых адаптеры начинают терять данные.

- **Занятый ключ возвращает `false` из `_insert`.** При таком ответе базовый `save()`
  перечитывает строку и повторяет операцию как обновление, если строка найдена.
  Этот сценарий поддерживает и адаптеры, написанные для 3.1.8.
  При сбое вставки или неверных данных в наследнике `BaseDbAdapter` возвращайте
  `this.insertFailed(request)` с тем же `IQuery`, который получил `_insert`.
  Для `insert()` результатом будет `false`, а `save()` завершится без повторной выборки.
  Повтор уже записанной строки после сбоя сети может дать ложный `false`.
  Недопустим `UPSERT`, который молча заменяет чужую запись. `MongoAdapter` создаёт по ключу
  уникальный индекс (если в базе ещё нет дублей) и дополнительно проверяет ключ перед вставкой.
- **`_update` мержит переданные поля поверх сохранённой строки.** Поля со значением
  `undefined` считаются незаданными и не записываются: иначе частичный `model.update()`
  стирает остальные данные.
- **`query` — полный фильтр для `_update` и `_remove`.** Строка меняется, только если
  совпали все поля условия, как в `_select`. Если в условии только первичный ключ,
  семантика прежняя. Отсутствие совпадений — не ошибка (`true`), строка не меняется.
  Иначе составной ключ (`userId` и `platform` у `UsersData` или ключ вашей таблицы)
  учитывался бы при чтении, но не при записи.
- **Удаляйте из фильтра поля, по которым не нужен отбор.** Явное `undefined` участвует в сравнении у `FileAdapter`. При записи не передавайте пустой фильтр. `MongoAdapter` отклоняет его для обновления и удаления, а при вставке требует первичный ключ. Числовой ключ `0` допустим.
- **Исключения из `_insert`, `_update`, `_remove` не бросаются.** Ошибка прервёт
  обработку запроса, а платформа ждёт штатный ответ. Обработайте её внутри метода и
  верните `false`.

## Правила модели

Встроенные адаптеры применяют правила по-разному. Для обычных строк `FileAdapter` сохраняет начало строки до `max`, а `MongoAdapter` при сокращении включает в лимит многоточие и преобразует значения полей `integer` в числа, а `bool` в логические значения. Если точный формат важен, нормализуйте данные в приложении перед записью.

Имя таблицы `FileAdapter` задаёт один файл внутри каталога базы. Пустое имя, разделители пути,
двоеточие, нулевой байт и служебные ключи объекта недопустимы. Адаптер проверяет имена
из схемы при `ensureSchema`, остальные при первом обращении. При недопустимом имени
`ensureSchema` возвращает `false` и сохраняет прежние настройки TTL всего набора.

Перед записью значения нужно привести к правилам модели: от них зависит и размер строки,
и то, найдёт ли модель запись после сохранения. Модель передаёт правила в том же `IQuery`,
что и данные (см. [пример запроса](#что-модель-передаёт)).

Помимо условий поиска и новых значений, в `IQuery.rules` приходят типы и ограничения
полей. Проверяйте их перед передачей значений драйверу. Адаптер может использовать правила
для подготовки данных, например для сериализации объекта в JSON в SQL-базе.

Сохраняйте исходное значение ключа. Если ключ превышает заданный лимит, отклоните запись:
по обрезанному значению модель её не найдёт. Так поступают `FileAdapter` и
`MongoAdapter`.

```ts
import type { IQuery, IQueryData } from 'umbot';

function oversizedKeyField(query: IQuery, data: IQueryData): string | null {
    const keyFields = new Set([String(query.primaryKeyName), ...(query.uniqueKeys ?? [])]);
    for (const rule of query.rules) {
        // max относится к строковым полям; значение другого типа не трогаем.
        if (rule.max === undefined) continue;
        if (rule.type !== 'string' && rule.type !== 'text') continue;
        for (const field of rule.name) {
            const value = data[field];
            // Ключ длиннее max отклоняем: обрезанный ключ модель уже не найдёт.
            if (keyFields.has(field) && typeof value === 'string' && value.length > rule.max) {
                return field;
            }
        }
    }
    return null;
}
```

Вызовите проверку в `_insert` и `_update` до записи: найденное поле — причина отклонить
запись. Обычные строковые поля `FileAdapter` и `MongoAdapter` могут обрезать по `max`.
Проверяйте тип значения до применения строковых операций: `Text.resize` из `umbot` на
числе падает, а приведение числового ключа к строке сломает поиск по исходному значению.

Перед отправкой данных драйверу проверяйте имена полей и форму фильтра. Значения
передавайте параметрами драйвера, а не склейкой строки: они приходят из сообщений
пользователей. Имена таблиц и полей берутся из кода, но в DDL их нельзя параметризовать —
подставляйте только проверенные имена в кавычках. Для SQL-баз переопределите
`escapeString`: базовая реализация только приводит значение к строке и не экранирует
кавычки.

## Соберём адаптер целиком

Соберём обязательные методы из статьи в один класс. По устройству он повторяет
сгенерированный каркас, но записан целиком: строки хранятся в памяти процесса, поэтому
сценарий со счётом из начала статьи можно запустить сразу — замените `CatalogDbAdapter`
на `DemoDbAdapter`. Для настоящей базы останется заменить `#tables`
вызовами драйвера.

```ts
import type { IModelRes, IQuery, IQueryData, TKey } from 'umbot';
import { BaseDbAdapter } from 'umbot/plugins';

export class DemoDbAdapter extends BaseDbAdapter {
    // Таблица → ключ строки → строка. В рабочем адаптере здесь будет драйвер.
    #tables = new Map<string, Map<string, IQueryData>>();

    isConnected(): boolean {
        return true;
    }

    _select({ tableName }: IQuery, where: IQueryData | null, isOne: boolean): IModelRes {
        const rows = [...this.#getTable(tableName).values()].filter((row) => matches(row, where));
        if (rows.length === 0) {
            // Пустая выборка — не ошибка: selectOne() вернёт status: false, и save() выберет insert.
            return { status: false };
        }
        if (!isOne) {
            return { status: true, data: rows };
        }
        const first = rows[0];
        return first ? { status: true, data: first } : { status: false };
    }

    _insert(request: IQuery): boolean {
        const { tableName, primaryKeyName, uniqueKeys, data } = request;
        if (!data) return this.insertFailed(request);
        const key = rowKey(primaryKeyName, uniqueKeys, data);
        if (key === null) return this.insertFailed(request);
        const table = this.#getTable(tableName);
        if (table.has(key)) return false;
        table.set(key, { ...data });
        return true;
    }

    _update(request: IQuery): boolean {
        const { tableName, primaryKeyName, uniqueKeys, query, data } = request;
        if (!query || !data) return false;
        const keyFields = new Set([String(primaryKeyName), ...(uniqueKeys ?? [])]);
        const changes = Object.fromEntries(
            Object.entries(data).filter(
                ([field, value]) => value !== undefined && !keyFields.has(field),
            ),
        );
        if (Object.keys(changes).length === 0) return true;
        const table = this.#getTable(tableName);
        for (const [key, row] of table) {
            // Условие — полный фильтр: ключ и дополнительные поля.
            if (matches(row, query)) {
                table.set(key, { ...row, ...changes });
            }
        }
        return true;
    }

    _remove({ tableName, query }: IQuery): boolean {
        if (!query) return false;
        const table = this.#getTable(tableName);
        for (const [key, row] of table) {
            if (matches(row, query)) {
                table.delete(key);
            }
        }
        return true;
    }

    #getTable(tableName: string): Map<string, IQueryData> {
        let table = this.#tables.get(tableName);
        if (!table) {
            table = new Map();
            this.#tables.set(tableName, table);
        }
        return table;
    }
}

function matches(row: IQueryData, where: IQueryData | null): boolean {
    return Object.entries(where ?? {}).every(([field, value]) => {
        return Object.hasOwn(row, field) && row[field] === value;
    });
}

function rowKey(
    primaryKeyName: TKey,
    uniqueKeys: readonly string[] | undefined,
    data: IQueryData,
): string | null {
    const id = data[String(primaryKeyName)];
    if (id === undefined || id === null || id === '') {
        return null;
    }
    const keys = uniqueKeys ?? [];
    // Без значения составного поля ключ строится по первичному — как в FileAdapter.
    if (keys.some((field) => data[field] === undefined || data[field] === null)) {
        return String(id);
    }
    return JSON.stringify([id, ...keys.map((field) => data[field])]);
}
```

Для `selectOne()` `_select` возвращает `{ status: false }` без `error` на пустую выборку. `_insert` не
перезаписывает занятый ключ. `_update` пропускает `undefined` и ключевые поля, а условие
проверяет целиком. Эти четыре правила — часть контракта, которую чаще всего нарушают.

В демо-адаптере нет соединения: `isConnected()` всегда возвращает `true`. Настоящей базе
нужен пул и его закрытие — об этом следующий раздел.

## Соединение и произвольные запросы

Операции из контракта выполняются поверх соединения. Жизненный цикл задаёт базовый класс,
но само соединение создаёт адаптер.

### Пул соединений

Создайте пул в `connect()` и переиспользуйте его в операциях чтения и записи. Параметры
подключения передаются в конструктор: `new MyDbAdapter({ host, database })`. Внутри они
доступны в `this._dbOptions`. Данные соединения,
которые нужны моделям для `query(callback)`, можно хранить в
`this.databaseInfo` — защищённом свойстве `BaseDbAdapter`. У активного адаптера оно совпадает с
`this._appContext.database.databaseInfo`, а после замены адаптера на другой остаётся за старым
(поэтому прямое обращение к `appContext.database.databaseInfo` в `destroy()` после замены задело
бы уже новый адаптер). К вызову `connect()` базовый класс уже связал
адаптер с контекстом приложения. Задайте в настройках драйвера ограниченные тайм-ауты
подключения и запросов: иначе зависший запрос удержит обработку. Закрывайте пул в
`destroy()` и учитывайте повторный вызов.

```ts
import type { IDatabaseInfo } from 'umbot';
import { BaseDbAdapter } from 'umbot/plugins';

// Клиент драйвера: в реальном адаптере — пул из пакета вашей СУБД.
interface IDbClient {
    query(sql: string): Promise<unknown>;
    end(): Promise<void>;
}

interface IMyDbInfo extends IDatabaseInfo {
    client: IDbClient | null;
}

abstract class MyDbAdapter extends BaseDbAdapter<IMyDbInfo> {
    protected abstract createClient(): Promise<IDbClient>;

    async connect(): Promise<boolean> {
        // Повторный connect после сбоя не должен оставить старый пул открытым.
        await this.destroy();
        this.databaseInfo = {
            client: await this.createClient(),
        };
        return true;
    }

    async isConnected(): Promise<boolean> {
        const client = this.databaseInfo?.client;
        if (!client) return false;
        try {
            // Дешёвый запрос проверяет, что соединение живо; для другой базы — её ping.
            await client.query('SELECT 1');
            return true;
        } catch {
            return false;
        }
    }

    async destroy(): Promise<void> {
        const client = this.databaseInfo?.client;
        // Сначала обнуляем: повторный вызов не должен закрыть пул дважды.
        this.databaseInfo = { client: null };
        await client?.end();
    }
}
```

`isConnected()` нужен приложению и самому адаптеру: через `model.isConnected()` можно
проверить базу перед фоновой операцией. Перед каждым запросом ядро его не вызывает;
если соединение потеряно, операция должна вернуть `false` или `error`, а не исключение.

<a id="произвольные-запросы-через-_query"></a>

### Произвольные запросы через `_query`

Если разработчику приложения нужно выполнить «сырой» SQL-запрос или агрегацию, он
использует метод `model.query(callback)`. Публичный `query` в `BaseDbAdapter` передаёт
вызов в `_query`. По умолчанию `_query` возвращает `null`. Если вы хотите поддержать
кастомные запросы, переопределите `_query`.

Контракт callback (`TQueryCb`): `(client, db) => Promise<IModelRes>`. Первый параметр —
клиент подключения, второй — объект базы данных (`db` у Mongo — это `client.db(...)`, у
SQL-баз можно передать тот же пул). Callback возвращает `IModelRes`; адаптер отдаёт
пользователю содержимое `data` при `status: true` и `null` при ошибке.

```ts
import type { TQueryCb } from 'umbot';

abstract class MyDbAdapter extends BaseDbAdapter<IMyDbInfo> {
    async _query(callback: TQueryCb): Promise<unknown> {
        const client = this.databaseInfo?.client;
        if (!client) return null;
        try {
            // Второй аргумент — дескриптор базы; для SQL подойдёт тот же пул.
            const result = await callback(client, client);
            return result.status ? result.data : null;
        } catch {
            // Ошибка произвольного запроса не должна прерывать обработку запроса бота.
            return null;
        }
    }
}
```

Класс продолжает пример с пулом: `IMyDbInfo` и `IDbClient` определены выше.

## Проверка и публикация

Тесты из каркаса — минимальный контракт. Переведите их на тестовую базу и оставьте
зелёными. Затем вернитесь к `check-db.ts` из начала статьи и подключите свой адаптер
вместо заготовки: счёт должен расти у одного пользователя и начинаться заново у другого,
а после перезапуска процесса данные сохраняются.

Для публикации оформите пакет по
[требованиям к внешнему адаптеру](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/external-db-adapter-spec):
`umbot` в `peerDependencies`, драйвер в `dependencies`; юнит-тесты — с заглушкой драйвера,
интеграционные — на изолированной тестовой базе.

Выбирая хранилище для публичного бота, учитывайте, как растёт таблица `UsersData` и
сколько стоит каждое сохранение. У `FileAdapter` это особенно заметно на платформах, где
идентификатор в запросе задаёт отправитель. Подробнее в
[разделе о хранении состояния](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/performance-and-guarantees#платформы-без-подписи).

## Готовые адаптеры

Если писать свой адаптер не нужно, начните с готового:

| Адаптер               | Когда подходит                                        |
| --------------------- | ----------------------------------------------------- |
| `FileAdapter`         | Один экземпляр приложения, данные в файле             |
| `MongoAdapter`        | Несколько экземпляров, индексы и TTL                  |
| `umbot-knex-adapter`  | PostgreSQL, MySQL/MariaDB, SQLite, MSSQL              |
| `umbot-ydb-adapter`   | YDB                                                   |
| `umbot-redis-adapter` | Redis: несколько экземпляров, TTL и вторичные индексы |

Пакеты, версии и статус — в
[реестре экосистемы](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/ecosystem).

## Рекомендации

Перед публикацией проверьте сценарии, которые чаще всего ломают адаптер:

1. `selectOne()` на пустой выборке (ключ, скан, пустая таблица) возвращает
   `{ status: false }` без `error`, а сбой драйвера — с `error`.
2. Один `userId` на двух платформах даёт две независимые записи.
3. `_update` и `_remove` с правильным ключом и несовпадающим дополнительным условием
   не меняют строку.
4. Частичный `update` не стирает поля со значением `undefined`.
5. `_insert` с занятым ключом возвращает `false` и не перезаписывает запись.
6. Повторный `ensureSchema` и вызов с одной таблицей ничего не ломают.
7. Все обращения к базе имеют ограниченный тайм-аут.
8. Токены и содержимое `userData` не попадают в лог.

## Справочник методов

В таблицах перечислены обязательные методы и опциональные переопределения. Контракт
описан в [начале статьи](#контракт-адаптера).

### Обязательные методы

| Метод                                                                                                     | Что реализовать                                          |
| --------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| `isConnected(): Promise<boolean> \| boolean`                                                              | Проверить, живо ли соединение, например сделать ping БД. |
| `_select(selectData: IQuery, where: IQueryData \| null, isOne: boolean): IModelRes \| Promise<IModelRes>` | Прочитать записи; `isOne` — вернуть объект, а не массив. |
| `_insert(insertData: IQuery): boolean \| Promise<boolean>`                                                | Добавить запись; `false` при ошибке или занятом ключе.   |
| `_update(updateData: IQuery): boolean \| Promise<boolean>`                                                | Изменить переданные поля строк, совпавших с условием.    |
| `_remove(removeData: IQuery): boolean \| Promise<boolean>`                                                | Удалить строки по условию.                               |

### Опциональные методы

| Метод                  | По умолчанию                          | Когда переопределяют                             |
| ---------------------- | ------------------------------------- | ------------------------------------------------ |
| `connect()`            | `true`                                | Драйвер открывает соединение или пул             |
| `destroy()`            | пусто                                 | Закрыть пул при остановке или замене адаптера    |
| `close(tableName)`     | пусто                                 | Освободить ресурсы конкретной таблицы            |
| `ensureSchema(tables)` | `true` — схема не готовится           | Базе нужны таблицы, колонки или индексы          |
| `_query(callback)`     | `null`                                | Нужны произвольные запросы через `model.query()` |
| `escapeString(str)`    | приведение к строке без экранирования | SQL-база: экранирование значений                 |
