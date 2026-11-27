import type { AppContext } from '../AppContext';
import type { IPlatformAdapter, TRunResult, TTurnConcurrencyMode } from '../interfaces/IBot';
import type { ITurnQueueContext } from '../interfaces/ICoordination';

/**
 * Контекст запроса для очереди. Getter на прототипе сохраняет ленивость busy-ответа
 * без создания accessor-свойства в каждом объекте горячего пути.
 * @internal
 */
export class TurnQueueContext implements ITurnQueueContext {
    readonly #adapter: IPlatformAdapter;

    constructor(
        readonly platform: string,
        readonly sessionKey: string,
        readonly mode: TTurnConcurrencyMode,
        readonly maxWait: number,
        readonly maxQueue: number,
        readonly appContext: AppContext,
        adapter: IPlatformAdapter,
    ) {
        this.#adapter = adapter;
    }

    get busyResponse(): TRunResult {
        return this.#adapter.getBusyResponse?.() ?? 'ok';
    }
}
