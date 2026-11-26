import type { AppContext } from '../core/AppContext';
import { IModelState, Model } from './db/Model';
import type { IModelRules } from './interface';

const RULES: IModelRules[] = [{ name: ['id', 'token'], type: 'string', max: 150 }];
const LABELS = { id: 'ID hash', token: 'Platform token' };

export interface IDocumentModelState extends IModelState {
    id: string;
    token: string | null;
}
/**
 * Хранилище токенов исходящих документов.
 * `id` — sha256 от платформы, получателя, имени и содержимого файла, поэтому
 * повторная отправка того же документа берёт готовый токен платформы.
 */
export class DocumentTokens extends Model<IDocumentModelState> {
    protected static readonly TABLE_NAME = 'DocumentTokens';
    public constructor(appContext: AppContext, id: string) {
        super(appContext);
        this.state.id = id;
        this.state.token = null;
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
