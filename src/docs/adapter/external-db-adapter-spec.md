# ТЗ: Внешние адаптеры баз данных для umbot

> **Статус:** техническое задание для сообщества / контрибьюторов.
> **Цель:** расширить набор поддерживаемых СУБД за пределами ядра `umbot`, чтобы любой разработчик мог опубликовать свой адаптер в npm и подключить его одной строкой — без изменения исходников фреймворка.

## 1. Мотивация

Из коробки `umbot` поставляет два DB-адаптера: `FileAdapter` (JSON-файл, для разработки) и `MongoAdapter` (production). Для production-нагрузок сообществу часто нужны Redis, PostgreSQL, SQLite, MySQL, DynamoDB и т.д.

Вместо того чтобы раздувать ядро и тянуть в `dependencies` драйверы всех СУБД, правильная модель — **внешние пакеты-адаптеры**. Фреймворк уже спроектирован под это: слой БД полностью абстрагирован интерфейсами, а подключение происходит через `bot.use()`.

Это ТЗ описывает, как написать такой внешний пакет, чтобы он корректно работал с `umbot` и был совместим с его системой метрик, жизненным циклом и типами.

## 2. Что уже есть во фреймворке (на что опираться)

### 2.1 Базовый класс `BaseDbAdapter`

Экспортируется из `umbot/plugins`:

```ts
import { BaseDbAdapter } from 'umbot/plugins';
```

Это абстрактный класс `Base<TDbInfo extends IDatabaseInfo>` (`src/plugins/db/Base/Base.ts`), реализующий `IDatabaseAdapter`. Он уже содержит:

- интеграцию с `AppContext` (хранение подключения в `appContext.database`);
- сбор метрик времени запросов (`EMetric.DB_SELECT/INSERT/UPDATE/REMOVE`) — публичные методы `select/insert/update/remove` оборачивают ваши `_select/_insert/_update/_remove`;
- готовую логику `save()` (insert-or-update) и `selectOne()`;
- управление жизненным циклом (`init`, `connect`, `destroy`, `close`).

**Правило:** наследуйтесь от `BaseDbAdapter` и переопределяйте только методы с подчёркиванием (`_select`, `_insert`, ...). Не переопределяйте публичные `select/insert/update/remove` — иначе сломаете метрики.

### 2.2 Контракт, который нужно реализовать

| Метод         | Сигнатура                                                                                            | Что делает                                        |
| ------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| `connect`     | `(): Promise<boolean> \| boolean`                                                                    | Установить соединение. Вернуть `true` при успехе. |
| `isConnected` | `(): Promise<boolean> \| boolean`                                                                    | Проверить, живо ли соединение (ping).             |
| `_select`     | `(selectData: IQuery, where: IQueryData \| null, isOne: boolean) => IModelRes \| Promise<IModelRes>` | Поиск записей.                                    |
| `_insert`     | `(insertData: IQuery) => boolean \| Promise<boolean>`                                                | Вставка. `true`/`false`.                          |
| `_update`     | `(updateData: IQuery) => boolean \| Promise<boolean>`                                                | Обновление. `true`/`false`.                       |
| `_remove`     | `(removeData: IQuery) => boolean \| Promise<boolean>`                                                | Удаление. `true`/`false`.                         |
| `destroy`     | `(): void \| Promise<void>`                                                                          | Закрыть пул/соединение при остановке.             |
| `close`       | `(tableName: string) => void \| Promise<void>`                                                       | Освободить ресурсы конкретной таблицы.            |

Опционально:

| Метод          | Когда переопределять                                                                                      |
| -------------- | --------------------------------------------------------------------------------------------------------- |
| `_query`       | Если хотите поддержать `model.query(callback)` — произвольный запрос. По умолчанию возвращает `null`.     |
| `escapeString` | Для SQL-баз **обязательно** переопределить: базовая реализация просто приводит к строке.                  |
| `ensureSchema` | Для баз со схемой (SQL) **обязательно**: создать недостающие таблицы, колонки и индексы. См. раздел ниже. |

### Подготовка схемы: `ensureSchema`

Фреймворк хранит данные в четырёх таблицах — `UsersData`, `ImageTokens`, `SoundTokens`, `DocumentTokens`. Кто их создаёт:

- **Хранилища без схемы** (`FileAdapter`, MongoDB) — сами: файл или коллекция появляются при первой записи.
- **Базы со схемой** (PostgreSQL, MySQL, SQLite и т.д.) — **адаптер**. Без этого первый же запрос упадёт с ошибкой
  «таблица не существует».

Для этого у адаптера есть метод `ensureSchema(tables)`. Фреймворк вызывает его **после каждого успешного `connect()`** и
**до первого запроса к базе** (параллельные запросы ждут его завершения). Само подключение ленивое: его запускает
первый запрос после запуска или явный `bot.connect()` — `bot.start()` базу не подключает.

В метод приходят описания таблиц: встроенные `DB_TABLES_SCHEMA` (экспортируется из `umbot`) и таблицы приложения из
`appConfig.dbTables`, если они заданы, — поэтому не рассчитывайте на фиксированный список имён. Описание таблицы: имя,
первичный ключ, `uniqueKeys`, поля с типами (`string` с `maxLength` / `text`), наборы полей для индексов и необязательный
`ttl` (поле-время и задержка в секундах; `0` — поле хранит момент удаления). Для SQL-базы создайте по `ttl` задание
очистки или партиционирование: фреймворк сам удаляет такие строки только в MongoDB и FileAdapter. Базовая реализация
ничего не делает и возвращает `true`.

#### Что метод делает с базой

| Состояние базы                                  | Действие адаптера                                                                                                              |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Таблицы нет                                     | Создать: колонки из `fields`, `PRIMARY KEY (primaryKeyName, ...uniqueKeys)` с `NOT NULL` у колонок ключа, индексы из `indexes` |
| Таблица есть, части полей из `fields` в ней нет | Добавить только недостающие колонки (`ALTER TABLE ... ADD COLUMN`)                                                             |
| Всё уже есть                                    | Ничего не менять                                                                                                               |

Требования:

- **Идемпотентность.** Повторный вызов ничего не пересоздаёт (`CREATE TABLE IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`):
  метод выполняется в каждом новом процессе, а в serverless — на каждом холодном старте.
- **Параллельный старт.** Перед созданием таблицы сериализуйте DDL для неё и повторно проверьте наличие таблицы.
  Если два инстанса добавляют одну колонку к существующей таблице, второй может получить «колонка уже существует».
  Обработайте этот исход или используйте `ADD COLUMN IF NOT EXISTS`, если СУБД его поддерживает.
- **Только добавление.** Существующие колонки, ключи и индексы метод не переименовывает, не удаляет и не меняет, данные
  не перезаписывает: он выполняется без человека при каждом старте, и разрушительное DDL здесь небезопасно. Такие
  изменения — миграция приложения.
- **Вызов с подмножеством таблиц** (например, store истории передаёт только свою таблицу) не сбрасывает подготовленное
  для остальных: TTL-политики и индексы таблиц вне аргумента сохраняются.
- **Индексы существующей таблицы.** Индексы создаваемой таблицы — обязательны. Добавлять недостающие индексы к уже
  существующей таблице адаптер решает сам: в PostgreSQL это блокирует запись, и делать это при старте небезопасно.
  `umbot-ydb-adapter` индексы добавляет, `umbot-knex-adapter` — нет: новый индекс для существующей таблицы создаёт
  миграция.
- **Сбой** (нет прав на DDL): вернуть `false` или бросить исключение — фреймворк запишет ошибку в лог и продолжит работу.

`MongoAdapter` в `ensureSchema` создаёт индексы из `indexes` и TTL-индексы по `table.ttl`; коллекции MongoDB создаёт сама.

#### Пример для PostgreSQL

Адаптер сначала читает список колонок. Новую таблицу он создаёт вместе с первичным ключом и индексами в одной транзакции.
Если создание индекса завершится ошибкой, транзакция откатит и таблицу, поэтому следующий запуск повторит всё создание.
Блокировка `pg_advisory_xact_lock` действует до конца транзакции. Инстанс, получивший блокировку, повторяет проверку
на том же соединении и создаёт таблицу, только если она ещё отсутствует. В существующей таблице адаптер добавляет
только недостающие колонки. [Транзакции node-postgres](https://node-postgres.com/features/transactions) ·
[Блокировки PostgreSQL](https://www.postgresql.org/docs/18/functions-admin.html#FUNCTIONS-ADVISORY-LOCKS)

Показаны `ensureSchema` и тип `databaseInfo`, поэтому класс объявлен `abstract`. Остальные методы контракта (`_select`,
`_insert`, `_update`, `_remove`, `isConnected`) обязательны и опущены. Пул создаётся в `connect()` с таймаутами
(раздел 4) и сохраняется в `this._appContext.database.databaseInfo`.

```ts
import { createHash } from 'node:crypto';
import { DatabaseError, Pool } from 'pg';
import type { PoolClient } from 'pg';
import { BaseDbAdapter } from 'umbot/plugins';
import type { IDatabaseInfo, IDbFieldSchema, IDbTableSchema } from 'umbot';

/** Пул соединений: создаётся в connect() и хранится в databaseInfo. */
interface IPgDbInfo extends IDatabaseInfo {
    pool: Pool | null;
}

/** Колонки таблицы: дешёвая проверка вместо DDL — метод выполняется при каждом холодном старте. */
const SELECT_COLUMNS =
    'SELECT column_name FROM information_schema.columns ' +
    'WHERE table_schema = current_schema() AND table_name = $1';

/** Сериализация создания таблицы между инстансами, работающими с одной схемой. */
const LOCK_TABLE_CREATION =
    'SELECT pg_advisory_xact_lock(hashtext(current_schema()::text), hashtext($1))';

/** Идентификатор в кавычках: кавычка внутри имени не ломает запрос. */
const quoteIdent = (name: string): string => `"${name.replaceAll('"', '""')}"`;

/** Тип колонки PostgreSQL по описанию поля umbot. */
const columnType = (field: IDbFieldSchema): string =>
    field.type === 'text' ? 'TEXT' : `VARCHAR(${field.maxLength ?? 255})`;

/** Код ошибки PostgreSQL «колонка уже существует». */
const DUPLICATE_COLUMN = '42701';

export abstract class PgAdapter extends BaseDbAdapter<IPgDbInfo> {
    /**
     * Создаёт недостающие таблицы и индексы, добавляет недостающие колонки.
     * @param tables Описания таблиц от umbot
     * @returns true, если схема готова; false, если нет пула. Ошибка DDL уйдёт фреймворку —
     *   тот запишет её в лог и продолжит работу
     */
    async ensureSchema(tables: readonly IDbTableSchema[]): Promise<boolean> {
        const pool = this._appContext.database.databaseInfo?.pool;
        if (!pool) {
            return false;
        }
        for (const table of tables) {
            let existing = await this.#readColumns(pool, table.tableName);
            if (existing.size === 0) {
                existing = await this.#createTableIfMissing(pool, table);
            }
            if (existing.size > 0) {
                await this.#addMissingColumns(pool, table, existing);
            }
        }
        return true;
    }

    /** Читает колонки через пул или через соединение активной транзакции. */
    async #readColumns(db: Pool | PoolClient, tableName: string): Promise<Set<string>> {
        const { rows } = await db.query<{ column_name: string }>(SELECT_COLUMNS, [tableName]);
        return new Set(rows.map((row) => row.column_name));
    }

    /** Создаёт новую таблицу и индексы либо возвращает колонки уже созданной таблицы. */
    async #createTableIfMissing(pool: Pool, table: IDbTableSchema): Promise<Set<string>> {
        const client = await pool.connect();
        let discard = false;
        try {
            await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
            await client.query(LOCK_TABLE_CREATION, [table.tableName]);
            const existing = await this.#readColumns(client, table.tableName);
            if (existing.size === 0) {
                await this.#createTable(client, table);
            }
            await client.query('COMMIT');
            return existing;
        } catch (error) {
            try {
                await client.query('ROLLBACK');
            } catch {
                // После сбоя отката соединение нельзя отдавать следующей операции.
                discard = true;
            }
            throw error;
        } finally {
            client.release(discard);
        }
    }

    /** Новая таблица: колонки, первичный ключ и индексы. */
    async #createTable(client: PoolClient, table: IDbTableSchema): Promise<void> {
        const key = [table.primaryKeyName, ...table.uniqueKeys];
        const columns = Object.entries(table.fields).map(
            ([name, field]) =>
                `${quoteIdent(name)} ${columnType(field)}${key.includes(name) ? ' NOT NULL' : ''}`,
        );
        await client.query(
            `CREATE TABLE IF NOT EXISTS ${quoteIdent(table.tableName)} ` +
                `(${columns.join(', ')}, PRIMARY KEY (${key.map(quoteIdent).join(', ')}))`,
        );
        for (const fields of table.indexes) {
            // Индекс по началу первичного ключа дублировал бы сам ключ
            if (fields.every((field, i) => key[i] === field)) {
                continue;
            }
            // Хэш сохраняет уникальность индексов при одинаковых префиксах длинных имён.
            const hash = createHash('sha256')
                .update(JSON.stringify([table.tableName, fields]))
                .digest('hex')
                .slice(0, 32);
            const name = `umbot_${hash}`;
            await client.query(
                `CREATE INDEX IF NOT EXISTS ${quoteIdent(name)} ` +
                    `ON ${quoteIdent(table.tableName)} (${fields.map(quoteIdent).join(', ')})`,
            );
        }
    }

    /**
     * Существующая таблица: добавляются только колонки, которых в ней нет.
     * Индексы не создаются: на существующей таблице это блокирует запись.
     */
    async #addMissingColumns(
        pool: Pool,
        table: IDbTableSchema,
        existing: ReadonlySet<string>,
    ): Promise<void> {
        for (const [name, field] of Object.entries(table.fields)) {
            if (existing.has(name)) {
                continue;
            }
            try {
                await pool.query(
                    `ALTER TABLE ${quoteIdent(table.tableName)} ` +
                        `ADD COLUMN ${quoteIdent(name)} ${columnType(field)}`,
                );
            } catch (error) {
                // Параллельный старт инстансов: колонку уже добавил другой
                if (!(error instanceof DatabaseError) || error.code !== DUPLICATE_COLUMN) {
                    throw error;
                }
            }
        }
    }
}
```

Имена таблиц и колонок приходят из кода — встроенные таблицы и `appConfig.dbTables`, — а не от пользователей бота. Но
в DDL они вставляются только через `quoteIdent`: параметризовать идентификаторы нельзя. Для другой СУБД замените запрос
к `information_schema` и код ошибки «колонка уже существует» на свои. Готовые реализации —
[umbot-knex-adapter](https://github.com/max36895/umbot-knex-adapter) и
[umbot-ydb-adapter](https://github.com/max36895/umbot-ydb-adapter).

### 2.3 Форматы данных

**Вход — `IQuery`** (что фреймворк передаёт в ваши методы):

```ts
{
  tableName: 'UsersData',       // имя таблицы/коллекции
  primaryKeyName: 'userId',     // первичный ключ (string | number | null)
  query: { userId: '123', platform: 'telegram' }, // условия WHERE (может быть null)
  uniqueKeys: ['platform'],     // поля составного ключа (опционально, с 3.1.4)
  data: { name: 'John' },       // данные для SET/INSERT (может быть null)
  rules: [{ name: ['name'], type: 'string', max: 50 }] // правила валидации
}
```

**`uniqueKeys` — составной ключ.** Если значение первичного ключа уникально только в паре с другими полями,
модель передаёт эти поля в `uniqueKeys` и добавляет их в `query` для select/update/remove. Так устроена `UsersData`:
`userId` уникален в пределах платформы (пользователь Telegram 42 и пользователь VK 42 — разные люди), поэтому
запрос выглядит как `{ userId: '42', platform: 'telegram' }`, а `uniqueKeys: ['platform']`. Адаптер, который
фильтрует по всем полям `query` (SQL `WHERE`, фильтр MongoDB), поддерживает это без изменений. Адаптер, который
ищет запись только по `primaryKeyName` (например, по ключу объекта, как `FileAdapter`), обязан учитывать и поля
`uniqueKeys` — иначе записи разных пользователей сольются. `FileAdapter` хранит такие строки под ключом
`<platform>:<userId>` и сам переносит строки прежнего формата (ключ — `userId`) при первом обращении.

**Ключи не обрезаются.** Если правило модели задаёт `max` для ключевого поля, значение длиннее лимита
отклоняет вставку/обновление, а не обрезается: `select` ищет по исходному значению, и обрезанный ключ
сделал бы запись недоступной (а два ключа с общим префиксом — одной строкой).

**`query` — полный фильтр и для записи.** `_update`/`_remove` обязаны применять строку, только если
совпали все поля условия (как `_select`). Одиночный первичный ключ сохраняет прежнюю семантику; отсутствие
совпадений — не ошибка (`true`). Поле со значением `undefined` считается незаданным и условие не
ограничивает — так же, как при построении составного ключа строки. Иначе `update(scopeB, idA)` на адаптере,
знающем только первичный ключ, изменит чужую запись, хотя `select` её не нашёл бы.

**Условия — `IQueryData`.** Значения могут быть примитивами или объектами с операторами. Фреймворк не навязывает диалект — адаптер сам решает, как интерпретировать операторы (`$gt`, `$in` и т.д.):

```ts
{ userId: '123', platform: 'alisa' }              // равенство
{ age: { $gt: 18 }, status: 'active' }            // операторы
```

Рекомендуемый минимум операторов: `$gt`, `$gte`, `$lt`, `$lte`, `$ne`, `$in`.

**Выход `_select` — `IModelRes`:**

```ts
// успех: записи нашлись
{ status: true, data: [{ id: 1, name: 'Alice' }] }
// запись не найдена (пустая выборка)
{ status: false }
// ошибка
{ status: false, error: 'Connection timeout' }
```

**Важно:** `status: true` — только когда данные реально есть; при отсутствии записи возвращайте
`{ status: false }`. Так работают встроенные `FileAdapter` и `MongoAdapter`, а `Model.save()`
решает insert-vs-update по `selectOne().status` — ложный `status: true` на пустой выборке
сломает сохранение (update вместо insert).

При сбое обязательно заполняйте `error`: по нему ядро отличает «не найдено» от «БД не ответила» и во втором
случае не сохраняет `userData` запроса. Без `error` сбой выглядит как новый пользователь, и ядро вставит новую
запись.

**Важно:** не выбрасывайте исключения из `_select/_insert/_update/_remove`. Обрабатывайте ошибки внутри и возвращайте `status: false` / `false`.

### 2.4 Публичные типы для импорта

Все нужные типы доступны из корня `umbot` и `umbot/plugins`:

```ts
import {
    BaseDbAdapter, // базовый класс
} from 'umbot/plugins';

import type {
    IQuery, // структура запроса
    IQueryData, // условия/данные
    IModelRes, // результат _select
    IDbResult, // данные результата
    IAppDB, // опции подключения (host/user/pass/database/options)
    IDatabaseInfo, // что хранить в appContext.database.databaseInfo
    AppContext, // контекст приложения
} from 'umbot';
```

## 3. Требования к внешнему пакету

### 3.1 Структура пакета

```
umbot-<db>-adapter/
├── src/
│   └── index.ts          # экспорт класса адаптера
├── tests/
│   └── adapter.test.ts   # unit-тесты (jest)
├── package.json
├── tsconfig.json
└── README.md
```

### 3.2 package.json

```json
{
    "name": "umbot-<db>-adapter",
    "version": "1.0.0",
    "main": "./dist/index.js",
    "types": "./dist/index.d.ts",
    "files": ["dist"],
    "peerDependencies": {
        "umbot": ">=3.1.0"
    },
    "dependencies": {
        "<db-driver>": "^x.y.z"
    }
}
```

Ключевые моменты:

- `umbot` — **peerDependency**, а не dependency. Пользователь уже имеет `umbot` в проекте; адаптер не должен ставить свою копию.
- Драйвер конкретной СУБД (`ioredis`, `pg`, `better-sqlite3`, ...) — обычный `dependency` этого пакета. Так драйвер устанавливается только тем, кому адаптер реально нужен, и ядро `umbot` остаётся лёгким.
- Публикуйте только `dist` (`files: ["dist"]`).

### 3.3 Именование

- Пакет: `umbot-<db>-adapter` (например, `umbot-redis-adapter`, `umbot-postgres-adapter`).
- Класс: `<Db>Adapter` (например, `RedisAdapter`, `PostgresAdapter`).
- Поле `dbFormat`: уникальный идентификатор формата, например `'redis'`, `'postgres'`.

### 3.4 Шаблон реализации

```ts
import { BaseDbAdapter } from 'umbot/plugins';
import type { IQuery, IQueryData, IModelRes, IAppDB, IDatabaseInfo } from 'umbot';
// import драйвера вашей БД

interface IRedisDbInfo extends IDatabaseInfo {
    client: unknown | null; // здесь храните живое подключение
}

export class RedisAdapter extends BaseDbAdapter<IRedisDbInfo> {
    dbFormat = 'redis';

    constructor(options?: IAppDB) {
        super(options);
    }

    connect(): Promise<boolean> {
        // 1. создать клиент из this._dbOptions (host/user/pass/database/options)
        // 2. сохранить в this._appContext.database.databaseInfo
        //    (базовый класс уже создал пустой объект в init(); вы заполняете его
        //    своим клиентом/пулом — это конвенция, а не обязанность интеграции)
        // 3. вернуть true при успехе, false при ошибке (не бросать)
        return Promise.resolve(true);
    }

    isConnected(): boolean {
        // ping / проверка статуса клиента
        return Boolean(this._appContext.database.databaseInfo?.client);
    }

    async _select(
        selectData: IQuery,
        where: IQueryData | null,
        isOne: boolean,
    ): Promise<IModelRes> {
        try {
            // транслировать where (с операторами) в запрос вашей БД
            const rows: Record<string, unknown>[] = [];
            if (!rows.length) {
                return { status: false }; // не найдено — без error
            }
            return { status: true, data: isOne ? rows[0] : rows };
        } catch (e) {
            return { status: false, error: (e as Error).message };
        }
    }

    async _insert(insertData: IQuery): Promise<boolean> {
        try {
            return true;
        } catch {
            return false;
        }
    }

    async _update(updateData: IQuery): Promise<boolean> {
        try {
            return true;
        } catch {
            return false;
        }
    }

    async _remove(removeData: IQuery): Promise<boolean> {
        try {
            return true;
        } catch {
            return false;
        }
    }

    async destroy(): Promise<void> {
        // закрыть клиент/пул, обнулить databaseInfo
    }

    close(_tableName: string): void {
        // освободить ресурсы таблицы (если применимо)
    }
}
```

### 3.5 Подключение пользователем

```ts
import { Bot } from 'umbot';
import { TelegramAdapter } from 'umbot/plugins';
import { RedisAdapter } from 'umbot-redis-adapter';

const bot = new Bot()
    .use(new TelegramAdapter())
    .use(new RedisAdapter({ host: 'localhost', database: 'bot_db' }))
    .setAppConfig({/* ... */});
```

> ⚠️ В приложении может быть активен **только один** DB-адаптер. При подключении второго `BaseDbAdapter.init()` автоматически вызовет `destroy()` у предыдущего.

## 4. Требования к качеству

1. **Тесты.** Покрыть `_select/_insert/_update/_remove`, `connect`, `isConnected`, `destroy`. Внешние соединения мокать (`jest.fn()` / `jest.mock()`), реальных запросов в тестах быть не должно. Ориентир — `tests/DbModel/` в репозитории `umbot`.
2. **Обработка ошибок.** Никаких необработанных исключений из методов контракта — только `status: false` / `false`.
3. **Тайм-ауты.** Все обращения к БД должны иметь ограниченные тайм-ауты. Не создавать незавершаемых запросов в обработчиках.
4. **Экранирование.** Для SQL-баз переопределить `escapeString`. Не конкатенировать пользовательские значения в запрос — использовать параметризованные запросы.
5. **Секреты.** Не логировать пароли/токены. Использовать `this._appContext.logError/logWarn` (они маскируют секреты).
6. **TypeScript.** `strict: true`, без `any` (использовать `unknown` + сужение). JSDoc на русском для публичных методов.
7. **README.** Быстрый старт, пример подключения, таблица поддерживаемых операторов, ограничения.

## 5. Чек-лист готовности адаптера

- [ ] Наследуется от `BaseDbAdapter`, переопределены только `_`-методы.
- [ ] `connect`/`isConnected`/`destroy`/`close` реализованы и безопасны к повторному вызову.
- [ ] Для баз со схемой: `ensureSchema` создаёт недостающие таблицы и колонки, индексы новых таблиц; безопасен к
      повторному вызову и к параллельному старту инстансов, в том числе с подмножеством таблиц (TTL-политики и
      индексы остальных таблиц не сбрасываются).
- [ ] `_update` не перезаписывает поля со значением `undefined` (незаданные поля модели): иначе частичный
      `model.update()` стирает сохранённые данные.
- [ ] `_insert` с занятым ключом возвращает `false` и не перезаписывает запись — как `FileAdapter`, SQL (`INSERT`) и
      `umbot-ydb-adapter`. Если драйвер повторяет запрос после сбоя сети, повтор уже записанной строки может вернуть
      ложный `false` — это допустимо и описывается в README адаптера; `UPSERT`, который молча заменяет чужую запись, —
      нет.
- [ ] `_select` возвращает `IModelRes` (`status: true` только при найденных записях; отсутствие записи — `status: false`; ошибка — `status: false` с заполненным `error`).
- [ ] Нет исключений из методов контракта.
- [ ] Поддержаны операторы `$gt/$gte/$lt/$lte/$ne/$in` (минимум).
- [ ] `umbot` в peerDependencies, драйвер БД в dependencies.
- [ ] Тесты с моками проходят, покрытие ключевых веток.
- [ ] `npm run build` и `npm run lint` чистые.
- [ ] README с примером подключения.
- [ ] Учтены подводные камни из раздела 6 (`ensureSchema` в serverless, ключ в `UPDATE`, типы условий).

## 6. Подводные камни

Выявлены при разработке `umbot-knex-adapter` и `umbot-ydb-adapter`.

- **`ensureSchema` на каждом холодном старте.** Фреймворк вызывает метод после каждого `connect()`, а в serverless
  (Cloud Functions) это каждый новый экземпляр функции. Сначала проверьте схему одним дешёвым запросом (например,
  `SELECT <все колонки> FROM <таблица> LIMIT 0`) и выполняйте DDL, только если он упал, — как пример в разделе
  «Подготовка схемы».
- **Колонки ключа приходят и в данных `UPDATE`.** `Model.update()` и `save()` убирают из `data` только
  `primaryKeyName`, поля `uniqueKeys` (`platform` у `UsersData`) остаются и в `data`, и в `query`. Если база не
  разрешает менять колонки первичного ключа (YDB), уберите их из `SET`.
- **Числа в строковых условиях.** `getQueryData` превращает числовые строки в числа (`` `userId`=123 `` → `123`),
  а `userId` хранится строкой. Строго типизированной базе нужно приводить значение к типу колонки, иначе запрос
  упадёт на несовпадении типов.
- **Драйвер только в ESM.** Пакет в CommonJS может подключить такой драйвер через `require()` на Node.js ≥ 20.19
  (минимальная версия umbot): соберите его с `"module": "Node20"` (TypeScript ≥ 5.9). Jest в режиме CommonJS такие
  модули не загружает — подменяйте драйвер фабриками `jest.mock()`.
- **`host` и `database` в `IAppDB` обязательны.** Если база умеет подключаться по переменным окружения, примите в
  конструкторе свой тип параметров с необязательными полями и передайте в `super()` пустые строки.
- **Вторичные индексы.** Не все базы выбирают индекс сами (YDB использует его только при явном `VIEW`). Поиск
  `ImageTokens`/`SoundTokens` идёт по `(platform, path)`, а не по ключу — без индекса он читает таблицу целиком.

## 7. Готовые и нужные адаптеры

| Адаптер                   | Пакет                                                                | Статус                |
| ------------------------- | -------------------------------------------------------------------- | --------------------- |
| PostgreSQL, MySQL, SQLite | [umbot-knex-adapter](https://github.com/max36895/umbot-knex-adapter) | готов (через Knex.js) |
| YDB (Yandex Database)     | [umbot-ydb-adapter](https://github.com/max36895/umbot-ydb-adapter)   | готов                 |
| Redis                     | `umbot-redis-adapter` (`ioredis`)                                    | нужен (кэш/сессии)    |
| DynamoDB                  | `umbot-dynamodb-adapter` (`@aws-sdk/client-dynamodb`)                | низкий приоритет      |
