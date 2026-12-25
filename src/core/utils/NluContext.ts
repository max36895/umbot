/**
 * Контекст вызова асинхронного NLU-провайдера.
 *
 * Один объект на запрос: `signal` создаётся только при первом чтении, поэтому
 * провайдер, которому отмена не нужна, не платит за `AbortController`.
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

    /** Сигнал отмены; `AbortController` создаётся при первом обращении. */
    get signal(): AbortSignal {
        return (this.#controller ??= new AbortController()).signal;
    }

    /** Отменяет запрос провайдера, если он подписался на `signal`. */
    abort(): void {
        this.#controller?.abort();
    }
}
