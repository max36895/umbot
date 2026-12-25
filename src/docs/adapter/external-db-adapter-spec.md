# Публикация внешнего адаптера базы данных

Адаптер уже работает в приложении: вы подключили его через `bot.use()`, прошли сценарий
со счётом и реализовали контракт по
[руководству](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/dbAdapter).
Если адаптера ещё нет, начните с руководства: эта статья предполагает, что контракт уже
реализован и проверен в приложении.

Следующий шаг — сделать его доступным другим проектам: собрать пакет
`umbot-<db>-adapter`, проверить и опубликовать в npm. Контракт, форматы `IQuery`/`IModelRes`
и базовая подготовка схемы описаны в руководстве — здесь они не повторяются. Эта статья
только о том, что отличает внешний пакет: упаковка, проверка установленного пакета,
ограничения драйверов и чек-лист перед публикацией. Почему пакет вообще нужен и что он даёт
пользователю — разберём сначала.

## Содержание

- [Зачем публиковать пакет](#зачем-публиковать-пакет)
- [Что должно работать до упаковки](#что-должно-работать-до-упаковки)
- [Подготовка схемы: ensureSchema](#подготовка-схемы-ensureschema)
- [Пакет](#пакет)
- [Проверка пакета](#проверка-пакета)
- [Особенности драйвера](#особенности-драйвера)
- [Чек-лист готовности](#чек-лист-готовности)
- [Готовые адаптеры](#готовые-адаптеры)
- [Справочник типов](#справочник-типов)

## Зачем публиковать пакет

Адаптер внутри приложения решает одну задачу: сохраняет состояние этого бота. Пакет решает
другую: передаёт адаптер другому приложению без копирования кода. Это оправдано, когда
несколько проектов работают с одной базой, адаптер обновляется отдельно от приложения или
вы обещаете пользователям совместимость с диапазоном umbot.

Разработчик приложения получает одну установку вместо копирования файла, совместимость с
версией umbot и типы. Автор — одну версию кода вместо копий в нескольких проектах.
Пользователь бота выигрывает косвенно: состояние не пропадает, параллельные запросы не
затирают записи, а обновление пакета не приносит вторую копию фреймворка.

Пакет — это продуктовый контракт. Пользователь ставит его одной командой и ожидает, что
адаптер:

- импортируется из `umbot-<db>-adapter` и имеет типы;
- не тянет вторую копию `umbot`;
- не теряет записи при составном ключе и параллельной записи;
- не пишет пароли и токены в логи;
- работает на его версии Node и umbot (`peerDependencies` пакета — проверенный диапазон,
  например `"umbot": "^3.2.0"` — это `>=3.2.0 <4.0.0`, то есть все 3.x начиная с 3.2.0;
  требование сверяется с npm при обновлении строки в реестре, как версии ниже);

Если адаптер нужен только вашему приложению, пакет не обязателен: руководство
заканчивается работающим адаптером. Пакет имеет смысл, когда адаптер переиспользуют, — тогда
его можно ставить в чужой проект без сюрпризов.

Ошибка в пакете дороже ошибки в приложении: её увидят все, кто его установил. Поэтому
требования ниже — не бюрократия, а условия, при которых пакет можно ставить в чужой проект.

## Что должно работать до упаковки

Пакет не исправляет контракт — он его упаковывает. Если адаптер теряет составной ключ или
возвращает `status: true` на пустом результате `selectOne()`, тесты пакета этого не заметят, а пользователь
увидит потерю данных. Поэтому сначала пройдите сценарии руководства.

| Что проверить                                                | Где описано                                                                                                                             |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| Адаптер подключается через `bot.use()` и сохраняет состояние | [Проверка заготовки через бота](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/dbAdapter#проверка-заготовки-через-бота)         |
| Реализованы `_select/_insert/_update/_remove/isConnected`    | [Контракт адаптера](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/dbAdapter#контракт-адаптера)                                 |
| `IQuery`, `uniqueKeys`, `data` и `rules`                     | [Что модель передаёт](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/dbAdapter#что-модель-передаёт)                             |
| `IModelRes`: `status`, `data`, `error`                       | [Что вернуть на чтение](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/dbAdapter#что-вернуть-на-чтение)                         |
| Запись: слияние полей, `undefined`, занятый ключ, `_remove`  | [Как сохранять изменения](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/dbAdapter#как-сохранять-изменения)                     |
| Правила модели и `escapeString`                              | [Правила модели](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/dbAdapter#правила-модели)                                       |
| Пул соединений, `destroy`, `_query`                          | [Соединение и произвольные запросы](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/dbAdapter#соединение-и-произвольные-запросы) |
| Схема, если база её требует                                  | [Подготовка таблиц и схемы](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/dbAdapter#подготовка-таблиц-и-схемы)                 |

Сценарии, которые ловят самые дорогие ошибки, перечислены в разделе
[«Рекомендации»](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/dbAdapter#рекомендации)
руководства. Прогоните их до упаковки: в пакете они станут регрессионными тестами.

## Подготовка схемы: ensureSchema

Если база требует схему (PostgreSQL, MySQL, SQLite, MSSQL, YDB), адаптер реализует `ensureSchema`.
Общие правила и короткий пример — в руководстве, раздел
[«Подготовка схемы»](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/dbAdapter#подготовка-схемы):
метод получает `IDbTableSchema`, вызывается после `connect()` и до первой операции и только
добавляет недостающее. Здесь — детали, которые не помещаются в руководство: холодные старты,
несколько процессов, подмножество таблиц и полная реализация для PostgreSQL.

Если таблица используется как имя файла или ключ объекта, проверьте имя при подготовке схемы.
Для операций без схемы такую проверку выполняют при первом обращении. Например, `FileAdapter`
отклоняет весь набор с недопустимым именем до применения настроек TTL.

Описание таблицы может содержать `ttl`: `field` — поле со временем, `seconds` — задержка
после значения; `0` означает, что поле хранит момент удаления. `MongoAdapter` создаёт по
нему TTL-индекс, `FileAdapter` удаляет строки при чтении и вставке. SQL-базе нужна периодическая
очистка или партиционирование: `ensureSchema` не удаляет данные при старте.

### Что происходит с базой

| Состояние базы                                  | Действие адаптера                                                                                                              |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Таблицы нет                                     | Создать: колонки из `fields`, `PRIMARY KEY (primaryKeyName, ...uniqueKeys)` с `NOT NULL` у колонок ключа, индексы из `indexes` |
| Таблица есть, части полей из `fields` в ней нет | Добавить только недостающие колонки (`ALTER TABLE ... ADD COLUMN`)                                                             |
| Всё уже есть                                    | Ничего не менять                                                                                                               |

Список в одном вызове — не весь рабочий сценарий. В приложении возможны параллельный старт
нескольких процессов и вызов с подмножеством таблиц, поэтому:

- **Идемпотентность.** Повторный вызов ничего не пересоздаёт (`CREATE TABLE IF NOT EXISTS`,
  `CREATE INDEX IF NOT EXISTS`): метод выполняется в каждом новом процессе, а в serverless — на
  каждом холодном старте.
- **Параллельный старт.** Перед созданием таблицы сериализуйте DDL для неё и повторно проверьте
  наличие таблицы. Если два инстанса добавляют одну колонку к существующей таблице, второй может
  получить «колонка уже существует». Обработайте этот исход или используйте
  `ADD COLUMN IF NOT EXISTS`, если СУБД его поддерживает.
- **Только добавление.** Существующие колонки, ключи и индексы метод не переименовывает, не
  удаляет и не меняет, данные не перезаписывает: он выполняется без человека при каждом старте,
  и разрушительное DDL здесь небезопасно. Такие изменения — миграция приложения.
- **Вызов с подмножеством таблиц.** `DbMessageHistoryStore` передаёт только свою таблицу. Такой
  вызов не должен сбрасывать подготовленное для остальных: TTL-политики и индексы таблиц вне
  аргумента сохраняются.
- **Индексы существующей таблицы.** Индексы создаваемой таблицы обязательны. Добавлять
  недостающие индексы к уже существующей таблице адаптер решает сам: в PostgreSQL это блокирует
  запись, и делать это при старте небезопасно. `umbot-ydb-adapter` индексы добавляет,
  `umbot-knex-adapter` — нет: новый индекс для существующей таблицы создаёт миграция.
  `umbot-redis-adapter` схемы не требует, поэтому недостающие индексы он пересобирает по уже
  записанным строкам.

Для MongoDB подготовка сводится к индексам: коллекции появляются при записи. `MongoAdapter`
создаёт индексы из `indexes` и TTL-индексы из `ttl`. Если у пользователя базы нет прав на
`createIndex`, адаптер пишет предупреждение и продолжает работу — поиск будет идти без индекса,
медленнее.

### Пример для PostgreSQL

Адаптер сначала читает список колонок дешёвым запросом. Новую таблицу он создаёт вместе с
первичным ключом и индексами в одной транзакции. Если создание индекса завершится ошибкой,
транзакция откатит и таблицу, поэтому следующий запуск повторит всё создание. Блокировка
`pg_advisory_xact_lock` действует до конца транзакции: инстанс, получивший её, повторяет
проверку на том же соединении и создаёт таблицу, только если она ещё отсутствует. В
существующей таблице адаптер добавляет только недостающие колонки.
[Транзакции node-postgres](https://node-postgres.com/features/transactions) ·
[Блокировки PostgreSQL](https://www.postgresql.org/docs/18/functions-admin.html#FUNCTIONS-ADVISORY-LOCKS)

Показаны `ensureSchema` и тип `databaseInfo`, поэтому класс объявлен `abstract`. Остальные
обязательные методы (`_select`, `_insert`, `_update`, `_remove`, `isConnected`) опущены. Пул
создаётся в `connect()` с таймаутами и сохраняется в `this.databaseInfo` (защищённое свойство
`BaseDbAdapter`; оно не теряется при замене адаптера на другой).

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

/** Список колонок дешевле DDL: метод выполняется при каждом холодном старте. */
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
        const pool = this.databaseInfo?.pool;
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
            // Индекс по префиксу ключа дублировал бы сам ключ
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

Имена таблиц и колонок приходят из кода (встроенные `DB_TABLES_SCHEMA` и `appConfig.dbTables`),
а не от пользователей бота. Но в DDL они вставляются только через `quoteIdent`: параметризовать
идентификаторы нельзя. Для другой СУБД замените запрос к `information_schema` и код ошибки
«колонка уже существует» на свои. Готовые реализации —
[umbot-knex-adapter](https://github.com/max36895/umbot-knex-adapter) и
[umbot-ydb-adapter](https://github.com/max36895/umbot-ydb-adapter).

## Пакет

Когда адаптер проходит сценарии, оформите его как пакет. Имена в примерах условные (`umbot-postgres-adapter`, `PostgresAdapter`); готовый SQL-адаптер — `umbot-knex-adapter` с классом `KnexAdapter`. Замените имя на свою базу.

### Имя и структура

- Пакет: `umbot-<db>-adapter` (например, `umbot-postgres-adapter`).
- Класс: `<Db>Adapter` (например, `PostgresAdapter`).
- Тест лежит рядом с адаптером — как в каркасе `npx umbot add db`.

```
umbot-<db>-adapter/
├── src/
│   ├── index.ts              # экспорт класса адаптера
│   ├── <Db>Adapter.ts        # реализация контракта
│   └── <Db>Adapter.test.ts   # тесты контракта
├── package.json
├── tsconfig.json
└── README.md
```

### package.json

```json
{
    "name": "umbot-<db>-adapter",
    "version": "1.0.0",
    "main": "./dist/index.js",
    "types": "./dist/index.d.ts",
    "files": ["dist"],
    "engines": {
        "node": ">=20.20.2"
    },
    "peerDependencies": {
        "umbot": "^3.2.0"
    },
    "dependencies": {
        "<db-driver>": "^x.y.z"
    }
}
```

Ключевые требования к упаковке:

- `umbot` — **peerDependency**, а не dependency. Пользователь уже имеет `umbot` в проекте;
  адаптер не должен ставить вторую копию фреймворка, иначе приложение получит два независимых
  состояния.
- Драйвер конкретной СУБД (`ioredis`, `pg`, `better-sqlite3`, ...) — обычный `dependency` этого
  пакета. Так драйвер устанавливается только тем, кому адаптер реально нужен, и ядро `umbot`
  остаётся лёгким.
- Публикуйте только `dist` (`files: ["dist"]`); `main` и `types` указывают на собранные файлы.

### Подключение в приложении

Установите пакет (например, `npm i umbot umbot-knex-adapter knex pg`) и подключите его к боту.

```ts
import { Bot } from 'umbot';
import { TelegramAdapter } from 'umbot/plugins';
import { PostgresAdapter } from 'umbot-postgres-adapter';

const bot = new Bot()
    .use(new TelegramAdapter())
    .use(new PostgresAdapter({ host: 'localhost', database: 'bot_db' }))
    .setAppConfig({
        // Остальные настройки приложения: команды, тексты, токены.
    });
```

`PostgresAdapter` получает настройки в конструкторе; подключение происходит при первом запросе
или явном `bot.connect()`. В приложении может быть активен только один адаптер БД — это
обеспечивает контекст при регистрации через `bot.use()` или `BaseDbAdapter.init()`. Подробности — в
[контракте адаптера](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/dbAdapter#контракт-адаптера).

## Проверка пакета

Проверьте отдельно ключ `0`, запись без первичного ключа и обновление или удаление с пустым фильтром. Некорректный запрос не должен менять произвольную строку. После `bot.clearUse()` адаптер должен освобождать собственное соединение независимо от последующего подключения другой базы. Проверьте замену во время `connect()` и `ensureSchema()`. После `await bot.close()` не должно оставаться открытых клиентов или незавершённых записей прежней БД.

Если сохранение состоит из нескольких операций, проверьте смену подключения между ними.
После повторной регистрации того же адаптера он не должен продолжать прежнюю запись в новой базе.

Проверка пакета отличается от проверки адаптера: нужно убедиться, что он ставится,
импортируется и ведёт себя так же, как исходники.

### Тесты

Сценарии контракта перечислены в руководстве, раздел
[«Рекомендации»](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/dbAdapter#рекомендации);
в пакете они должны остаться зелёными. Разделите тесты на два уровня:

- **Юнит-тесты** работают с заглушкой драйвера, без реальной сети. На них проверяются ветки,
  которые трудно получить на живой базе: отказ драйвера, занятый ключ, пустая выборка,
  несовпадающее дополнительное условие.
- **Интеграционные тесты** идут на изолированной тестовой базе и проверяют то, что заглушка не
  воспроизводит: реальные типы, DDL, транзакции и поведение драйвера при повторе.

Каркас `npx umbot add db` генерирует тесты на `node:test`. Если вы используете Jest, драйвер
подменяйте фабриками `jest.mock()`. Для ESM-only драйвера проверьте загрузку: на Node.js
20.20.2+ `require(ESM)` работает, но ESM с top-level await требует динамического `import()`.

Тест ниже — пример регрессии, которую пакет не должен потерять. Он проверяет, что обновление
по составному ключу не затрагивает запись другой платформы. Заготовка `CatalogDbAdapter`
создаётся командой `npx umbot add db Catalog`; если каркас назван иначе, замените имя класса.

```ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { IQuery } from 'umbot';
import { CatalogDbAdapter } from './db/CatalogDbAdapter.js';

/** Запрос в том виде, в каком его строит модель UsersData. */
function users(query: IQuery['query'], data: IQuery['data'] = null): IQuery {
    return {
        tableName: 'UsersData',
        primaryKeyName: 'userId',
        uniqueKeys: ['platform'],
        query,
        data,
        rules: [],
    };
}

test('update по составному ключу не меняет запись другой платформы', async () => {
    const db = new CatalogDbAdapter();
    await db.insert(users(null, { userId: '42', platform: 'telegram', data: 'tg' }));
    await db.insert(users(null, { userId: '42', platform: 'vk', data: 'vk' }));

    // Условие содержит оба поля ключа: обновляется только запись VK.
    await db.update(users({ userId: '42', platform: 'vk' }, { data: 'vk-new' }));

    const tg = await db.select(users(null), { userId: '42', platform: 'telegram' }, true);
    const vk = await db.select(users(null), { userId: '42', platform: 'vk' }, true);
    assert.equal((tg.data as { data: string }).data, 'tg');
    assert.equal((vk.data as { data: string }).data, 'vk-new');
});
```

### Ошибки, тайм-ауты и секреты

При сбое чтения верните `{ status: false, error }`. Базовый `save()` по этому результату
останавливает запись. При сбое обновления или удаления верните `false`. При занятом ключе
верните `false` из `_insert()`, чтобы базовый `save()` перечитал строку и обработал
конкурентную вставку. При сбое вставки наследник `BaseDbAdapter` может вернуть
`this.insertFailed(request)`, чтобы завершить `save()` без повторной выборки.
Этот метод возвращает `false` при вызове `insert()`.
Причина и последствия описаны в руководстве, разделы
[«Что вернуть на чтение»](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/dbAdapter#что-вернуть-на-чтение)
и [«Как сохранять изменения»](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/adapter/dbAdapter#как-сохранять-изменения).

Все обращения к драйверу — `connect`, ping, `select/insert/update/remove` — должны иметь
ограниченный тайм-аут. Зависший вызов держит очередь пользователя и HTTP-ответ, а `bot.close()`
ждёт завершения принятых запросов. Настройте тайм-аут в драйвере или в параметрах пула.

Не логируйте `_dbOptions`, пароли и токены. Используйте `this._appContext.logError/logWarn`:
они пишут в лог приложения и маскируют секреты в тексте и метаданных. README, `package.json`
и примеры не должны содержать реальных токенов — только переменные окружения.

### TypeScript и README

`strict: true`, без `any`: внешние данные сужайте через `unknown`. Публичные методы и типы
пакета сопровождайте JSDoc на русском — IDE покажет его пользователю.

README должен содержать быстрый старт, пример `bot.use()`, список поддерживаемых операторов,
ограничения (поведение при занятом ключе, TTL, индексы существующих таблиц) и проверенный
диапазон umbot.

### Импорт из установленного пакета

Соберите пакет (`npm run build`, затем `npm pack`) и установите полученный tgz в пустой проект.
Импортируйте класс из имени пакета и повторите `check-db.ts` из руководства, заменив импорт
`CatalogDbAdapter` на установленный пакет: счёт должен расти у одного пользователя и начинаться
заново у другого. Так проверяются `main`, `types`, `files` и экспорт класса: ошибки в них не
видны при запуске тестов из исходников. Убедитесь, что `umbot` не попал в `dependencies`
пакета.

Если проверка прошла, публикуйте пакет командой `npm publish`.

## Особенности драйвера

Драйверы отличаются не только синтаксисом. Ниже — ситуации, на которых спотыкались готовые
адаптеры; проверьте их на тестовой базе, а не только на заглушках.

- **`ensureSchema` на каждом холодном старте.** Фреймворк вызывает метод после каждого
  `connect()`, а в serverless (Cloud Functions) это каждый новый экземпляр функции. Сначала
  проверьте схему дешёвым запросом (например, `SELECT <все колонки> FROM <таблица> LIMIT 0`
  или запрос к `information_schema`, как в примере выше) и выполняйте DDL, только если он упал.
  Иначе каждый старт будет выполнять `CREATE TABLE` и брать блокировки.
- **Колонки ключа приходят и в данных `UPDATE`.** `Model.update()` и `save()` убирают из `data`
  только `primaryKeyName`, поля `uniqueKeys` (`platform` у `UsersData`) остаются и в `data`, и в
  `query`. Если база не разрешает менять ключевые колонки (YDB), уберите их из `SET`: в `data`
  остаются поля `uniqueKeys`, хотя в `query` они тоже входят.
- **Числа в строковых условиях.** `getQueryData` превращает в числа только канонические
  конечные значения без кавычек (`` `userId`=123 `` → `123`), а строки в кавычках и ведущие
  нули остаются строками. `userId` хранится строкой, поэтому строго типизированной базе нужно
  приводить значение к типу колонки, иначе запрос упадёт на несовпадении типов.
- **Драйвер только в ESM.** Пакет в CommonJS может подключить такой драйвер через `require()` на
  Node.js 20.20.2 или новее — минимальной версии, которую поддерживает umbot. Соберите его с
  `"module": "Node20"` (TypeScript ≥ 5.9); в тестах подменяйте фабриками `jest.mock()`.
- **`host` и `database` в `IAppDB` обязательны.** Если база умеет подключаться по переменным
  окружения, примите в конструкторе свой тип параметров с необязательными полями и передайте в
  `super()` пустые строки.
- **Вторичные индексы.** Не все базы выбирают индекс сами (YDB использует его только при явном
  `VIEW`). Поиск `ImageTokens` и `SoundTokens` идёт по `(platform, path)`, а не по ключу — без
  индекса он читает таблицу целиком.

## Чек-лист готовности

- [ ] Контракт и сценарии из руководства пройдены: чтение, запись, составной ключ, пустая
      выборка, занятый ключ.
- [ ] Если база требует схему: `ensureSchema` создаёт недостающие таблицы, колонки и индексы
      новых таблиц; безопасен к повторному вызову, параллельному старту и вызову с подмножеством
      таблиц.
- [ ] `umbot` в peerDependencies, драйвер в dependencies, `files: ["dist"]`.
- [ ] `npm run build` и `npm run lint` чистые; `main` и `types` указывают на существующие файлы.
- [ ] Юнит-тесты с заглушками проходят; интеграционные — на изолированной тестовой базе.
- [ ] `check-db.ts` проходит с адаптером, импортированным из установленного пакета.
- [ ] README: быстрый старт, операторы, ограничения, проверенный диапазон umbot.
- [ ] В логах, README и `package.json` нет паролей и токенов.
- [ ] Проверены сценарии из раздела [«Особенности драйвера»](#особенности-драйвера).

## Готовые адаптеры

`FileAdapter` и `MongoAdapter` входят в `umbot/plugins`. Внешние пакеты перечислены ниже; на их
примере можно сверить поведение своего адаптера.

| Адаптер                          | Пакет                                                                  | Статус                |
| -------------------------------- | ---------------------------------------------------------------------- | --------------------- |
| PostgreSQL, MySQL, SQLite, MSSQL | [umbot-knex-adapter](https://github.com/max36895/umbot-knex-adapter)   | готов (через Knex.js) |
| YDB (Yandex Database)            | [umbot-ydb-adapter](https://github.com/max36895/umbot-ydb-adapter)     | готов                 |
| Redis                            | [umbot-redis-adapter](https://github.com/max36895/umbot-redis-adapter) | готов                 |

Другие пакеты и требования к ним — в
[реестре экосистемы](https://www.maxim-m.ru/docs/umbot/v-3.2/guides/ecosystem).

## Справочник типов

Полный контракт и форматы — в руководстве. Здесь — типы, которые чаще всего нужны при
упаковке, схеме и тестах.

```ts
import { DB_TABLES_SCHEMA } from 'umbot'; // Встроенные описания таблиц, нужны в тестах ensureSchema
import { BaseDbAdapter } from 'umbot/plugins';

import type {
    AppContext, // Контекст приложения: database, логгер, метрики
    IAppDB, // Параметры подключения: host/user/pass/database/options
    IDatabaseAdapter, // Контракт целиком, если наследование невозможно
    IDatabaseInfo, // Тип appContext.database.databaseInfo
    IDbFieldSchema, // Описание колонки в ensureSchema
    IDbTableSchema, // Описание таблицы в ensureSchema
    IModelRes, // Результат _select
    IQuery, // Запрос, который получает адаптер
    IQueryData, // Условие или данные записи
    TQueryCb, // Callback для model.query()
} from 'umbot';
```
