/**
 * Контекст вызова асинхронного NLU-провайдера.
 *
 * Один объект на запрос: `signal` создаётся при первом чтении или при отмене.
 *
 * @internal
 */
import type { INluProviderContext } from '../interfaces/IAppContext';

/**
 * Реализация {@link INluProviderContext} с ленивым сигналом отмены.
 *
 * @internal
 */
export class NluContext implements INluProviderContext {
    #controller: AbortController | null = null;

    /** Сигнал провайдера, в том числе если отмена произошла до первого чтения. */
    get signal(): AbortSignal {
        return (this.#controller ??= new AbortController()).signal;
    }

    /** Отменяет запрос провайдера и сохраняет отмену для позднего чтения сигнала. */
    abort(): void {
        (this.#controller ??= new AbortController()).abort();
    }
}
