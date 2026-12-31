import type { AppContext } from '../core/AppContext';
import { IModelState, Model } from './db/Model';
import type { IModelRules } from './interface';

const RULES: IModelRules[] = [{ name: ['id', 'token'], type: 'string', max: 150 }];
const LABELS = { id: 'ID hash', token: 'Platform token', expiresAt: 'Expires at' };

/**
 * Сколько живёт строка кэша. Через 30 суток документ загружается заново:
 * платформа могла удалить вложение, а строка на каждый уникальный файл иначе
 * копится в таблице бесконечно.
 */
export const DOCUMENT_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export interface IDocumentModelState extends IModelState {
    id: string;
    token: string | null;
    /** `string` — ISO-строка или метка поля в attributeLabels, `Date` — значение из Mongo. */
    expiresAt: Date | string | null;
}
/**
 * Хранилище токенов исходящих документов.
 * `id` — sha256 от платформы, токена бота, имени и содержимого файла (VK
 * добавляет получателя), поэтому повторная отправка того же документа берёт
 * готовый токен платформы.
 */
export class DocumentTokens extends Model<IDocumentModelState> {
    protected static readonly TABLE_NAME = 'DocumentTokens';
    public constructor(appContext: AppContext, id: string) {
        super(appContext);
        this.state.id = id;
        this.state.token = null;
        this.state.expiresAt = null;
    }

    get id(): string {
        return this.state.id as string;
    }
    set id(id: string) {
        this.state.id = id;
    }

    get token(): string {
        return this.state.token as string;
    }
    set token(token: string) {
        this.state.token = token;
    }

    /**
     * Момент, после которого токен не используется. Для MongoDB поле служит
     * TTL-индексом, FileAdapter удаляет просроченные строки при обращении к
     * таблице; остальные адаптеры хранят значение как есть.
     */
    get expiresAt(): Date | null {
        const value = this.state.expiresAt;
        if (value instanceof Date) {
            return value;
        }
        const time = typeof value === 'string' || typeof value === 'number' ? value : null;
        const date = time === null ? null : new Date(time);
        return date && Number.isFinite(date.getTime()) ? date : null;
    }
    set expiresAt(expiresAt: Date | string | null) {
        this.state.expiresAt = expiresAt;
    }

    /**
     * Удаляет прочитанную версию записи одним запросом. Платформа может выдать
     * тот же токен при повторной загрузке, поэтому сравнивается и срок действия.
     * @param token Токен из прочитанной записи
     * @param expiresAt Срок действия в представлении адаптера БД
     * @returns Результат удаления, если прочитанный срок можно сравнить
     */
    public removeIfUnchanged(token: string, expiresAt: unknown): Promise<boolean> | undefined {
        if (
            typeof expiresAt !== 'string' &&
            !(typeof expiresAt === 'number' && Number.isFinite(expiresAt)) &&
            !(expiresAt instanceof Date && Number.isFinite(expiresAt.getTime()))
        ) {
            return undefined;
        }
        return this._appContext.database.adapter?.remove({
            ...this.queryData,
            query: { id: this.id, token, expiresAt },
            data: null,
            // Значения уже получены из БД и сравниваются в исходном виде.
            rules: [],
        });
    }

    protected getId(): 'id' {
        return 'id';
    }

    public tableName(): string {
        return DocumentTokens.TABLE_NAME;
    }

    public rules(): IModelRules[] {
        return RULES;
    }

    public attributeLabels(): IDocumentModelState {
        return LABELS;
    }
}
