/**
 * Модель и схема таблицы истории для `DbMessageHistoryStore`.
 *
 * Таблица не входит в `DB_TABLES_SCHEMA`: она нужна только приложениям с
 * включённой историей. Store передаёт схему в `ensureSchema()` лениво, при
 * первом обращении, поэтому обновление фреймворка без истории не меняет БД.
 *
 * @module extPlugins/messageHistory/MessageHistoryModel
 */
import { Model } from '../../models';
import type { IDbTableSchema, IModelRules, IModelState } from '../../models';
import type { AppContext } from '../../core/AppContext';

/**
 * Состояние записи истории.
 *
 * @internal
 */
export interface IHistoryModelState extends IModelState {
    id: string;
    platform: string;
    scopeId: string;
    role: string;
    text: string;
    at: string;
    sequence: string;
    eventType: string;
    messageId: string;
    payload: string;
}

const RULES: IModelRules[] = [
    { name: ['id', 'messageId'], type: 'string', max: 150 },
    { name: ['scopeId'], type: 'string', max: 64 },
    { name: ['role'], type: 'string', max: 16 },
    { name: ['platform'], type: 'string' },
    { name: ['at', 'sequence'], type: 'string', max: 20 },
    { name: ['eventType'], type: 'string', max: 32 },
    { name: ['text', 'payload'], type: 'text' },
];

const LABELS: IHistoryModelState = {
    id: 'ID',
    platform: 'Platform',
    scopeId: 'Conversation',
    role: 'Role',
    text: 'Text',
    at: 'Created at',
    sequence: 'Write order',
    eventType: 'Event type',
    messageId: 'Platform message id',
    payload: 'Payload',
};

/**
 * Схема таблицы `MessageHistory` для `IDatabaseAdapter.ensureSchema`.
 *
 * `DbMessageHistoryStore` создаёт таблицу этой схемой лениво при первом
 * обращении. Она нужна отдельно, когда таблица создаётся миграцией приложения
 * (опция `ensureSchema: false` у store): передайте схему в `ensureSchema` своей
 * миграции, чтобы структура совпала с той, что ждёт store.
 *
 * @example
 * ```ts
 * import { MESSAGE_HISTORY_TABLE } from 'umbot/extPlugins';
 *
 * // Миграция приложения: создать таблицу до включения store
 * await adapter.ensureSchema([MESSAGE_HISTORY_TABLE]);
 * const history = createMessageHistory({
 *     store: new DbMessageHistoryStore(appContext, { ensureSchema: false }),
 * });
 * ```
 */
export const MESSAGE_HISTORY_TABLE: IDbTableSchema = {
    tableName: 'MessageHistory',
    primaryKeyName: 'id',
    uniqueKeys: [],
    fields: {
        id: { type: 'string', maxLength: 150 },
        platform: { type: 'string' },
        scopeId: { type: 'string', maxLength: 64 },
        role: { type: 'string', maxLength: 16 },
        text: { type: 'text' },
        at: { type: 'string', maxLength: 20 },
        sequence: { type: 'string', maxLength: 20 },
        eventType: { type: 'string', maxLength: 32 },
        messageId: { type: 'string', maxLength: 150 },
        payload: { type: 'text' },
    },
    indexes: [['platform', 'scopeId', 'at']],
};

/**
 * CRUD-модель одной записи истории.
 *
 * @internal
 */
export class MessageHistoryModel extends Model<IHistoryModelState> {
    public constructor(appContext: AppContext) {
        super(appContext);
        this.state = {
            id: '',
            platform: '',
            scopeId: '',
            role: '',
            text: '',
            at: '',
            sequence: '',
            eventType: '',
            messageId: '',
            payload: '',
        };
    }

    protected getId(): 'id' {
        return 'id';
    }

    public tableName(): string {
        return MESSAGE_HISTORY_TABLE.tableName;
    }

    public rules(): IModelRules[] {
        return RULES;
    }

    public attributeLabels(): IHistoryModelState {
        return LABELS;
    }
}
