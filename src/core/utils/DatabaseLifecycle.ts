import { DB_TABLES_SCHEMA } from '../../models/db/schema';
import { isPromise } from '../../utils/isPromise';
import type { AppContext } from '../AppContext';
import type { IDatabaseAdapter } from '../interfaces/IBot';

const RETRY_MIN_MS = 5000;
const RETRY_MAX_MS = 60000;

type Connection = AppContext<unknown>['database'];

/** Одно подключение на регистрацию адаптера. Отсоединённая БД больше не публикует результаты. */
export class DatabaseLifecycle {
    readonly #context: AppContext<unknown>;
    readonly #closing = new Map<IDatabaseAdapter, Promise<void>>();
    #adapter: IDatabaseAdapter | undefined;
    #attempt: Promise<boolean> | undefined;
    #retryAt = 0;
    #retryDelay = 0;

    constructor(context: AppContext<unknown>) {
        this.#context = context;
    }

    /** Параллельные запросы ждут одну попытку вместе с подготовкой схемы. */
    connect(): Promise<boolean> {
        const db = this.#context.database;
        const adapter = db.adapter;
        if (!adapter) {
            return Promise.resolve(false);
        }
        if (db.isSendConnect) {
            return Promise.resolve(true);
        }
        if (Date.now() < this.#retryAt) {
            return Promise.resolve(false);
        }
        if (this.#attempt) {
            return this.#attempt;
        }
        const closing = this.#closing.get(adapter);
        if (closing) {
            // До вызова adapter.connect() нечего дожидаться при detach().
            // Новая регистрация уже может содержать строки, которые нужно сохранить сразу.
            return closing.then(() => this.#context.database === db && this.connect());
        }
        try {
            const result = this.#open(db, adapter);
            if (!isPromise(result)) {
                return Promise.resolve(result);
            }
            const attempt = result
                .catch((error: unknown) => this.#failed(db, error))
                .finally(() => {
                    if (this.#attempt === attempt) {
                        this.#attempt = undefined;
                    }
                });
            this.#attempt = attempt;
            return attempt;
        } catch (error) {
            return Promise.resolve(this.#failed(db, error));
        }
    }

    /** Синхронная БД должна быть готова к смене адаптера уже в этом же стеке вызовов. */
    #open(db: Connection, adapter: IDatabaseAdapter): boolean | Promise<boolean> {
        const connected = adapter.connect();
        return isPromise(connected)
            ? connected.then((ok) => this.#prepare(db, adapter, ok))
            : this.#prepare(db, adapter, connected);
    }

    #failed(db: Connection, error?: unknown): false {
        if (this.#context.database !== db) {
            return false;
        }
        if (error !== undefined) {
            this.#context.logError('Ошибка при подключении к базе данных: ' + String(error), {
                error,
            });
        }
        this.#retryDelay = Math.min(
            this.#retryDelay ? this.#retryDelay * 2 : RETRY_MIN_MS,
            RETRY_MAX_MS,
        );
        this.#retryAt = Date.now() + this.#retryDelay;
        this.#context.logError(
            'Не удалось подключиться к базе данных. Запросы обрабатываются без БД ' +
                '(userData не загружается и не сохраняется), следующая попытка подключения — через ' +
                `${this.#retryDelay / 1000} с.`,
        );
        return false;
    }

    /** Ошибка подготовки схемы не отменяет успешное подключение. */
    #prepare(
        db: Connection,
        adapter: IDatabaseAdapter,
        connected: boolean,
    ): boolean | Promise<boolean> {
        if (!connected || db !== this.#context.database) {
            return this.#failed(db);
        }
        if (!adapter.ensureSchema) {
            return this.#ready(db, true);
        }
        const tables = this.#context.appConfig.dbTables;
        try {
            const prepared = adapter.ensureSchema(
                tables.length ? [...DB_TABLES_SCHEMA, ...tables] : DB_TABLES_SCHEMA,
            );
            return isPromise(prepared)
                ? prepared.then(
                      (ok) => this.#ready(db, ok),
                      (error: unknown) => this.#ready(db, false, error),
                  )
                : this.#ready(db, prepared);
        } catch (error) {
            return this.#ready(db, false, error);
        }
    }

    #ready(db: Connection, prepared: boolean, error?: unknown): boolean {
        if (db !== this.#context.database) {
            return false;
        }
        if (!prepared) {
            this.#context.logError(
                error === undefined
                    ? 'DB-адаптер не смог подготовить схему (ensureSchema вернул false). Проверьте права на создание таблиц и индексов.'
                    : 'Ошибка при подготовке схемы базы данных: ' + String(error),
                { error },
            );
        }
        db.isSendConnect = true;
        this.#retryAt = this.#retryDelay = 0;
        return true;
    }

    /** Учитывает и плагины без BaseDbAdapter, назначающие адаптер прямо в init(). */
    register(before?: Connection, previousInfo?: unknown): void {
        const db = this.#context.database;
        const previous = this.#adapter;
        if (previous === db.adapter) {
            return;
        }
        this.#adapter = db.adapter;
        if (previous && db === before) {
            // Плагин изменил прежний объект. Его всё ещё используют connect и destroy старой БД.
            const next: Connection = {};
            if (db.adapter) {
                next.adapter = db.adapter;
            }
            if (db.databaseInfo !== previousInfo) {
                next.databaseInfo = db.databaseInfo;
            }
            this.#context.database = next;
            db.adapter = previous;
            db.databaseInfo = previousInfo;
        }
        if (previous) {
            this.#retire(previous);
        }
    }

    /** Снимает адаптер синхронно. Завершение уже начатой работы ждёт close(). */
    detach(): void {
        const adapter = this.#context.database.adapter;
        if (!adapter) {
            return;
        }
        this.#context.database = {};
        this.#adapter = undefined;
        this.#retire(adapter);
    }

    #retire(adapter: IDatabaseAdapter): void {
        const attempt = this.#attempt;
        this.#attempt = undefined;
        this.#retryAt = this.#retryDelay = 0;
        const previous = this.#closing.get(adapter);
        const cleanup = this.#destroy(adapter, attempt);
        const done = previous ? Promise.all([previous, cleanup]).then(() => undefined) : cleanup;
        const closing = done.finally(() => {
            if (this.#closing.get(adapter) === closing) {
                this.#closing.delete(adapter);
            }
        });
        this.#closing.set(adapter, closing);
    }

    async #destroy(adapter: IDatabaseAdapter, pending?: Promise<unknown>): Promise<void> {
        try {
            if (pending) {
                await pending;
            }
            await adapter.destroy();
        } catch (error) {
            this.#context.logError('Ошибка при уничтожении адаптера БД: ' + String(error), {
                error,
            });
        }
    }

    async close(): Promise<void> {
        this.detach();
        await Promise.all(this.#closing.values());
    }
}
