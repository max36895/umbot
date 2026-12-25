/**
 * Учитывает принятую работу до закрытия зависимостей бота.
 * @internal
 */
export class PendingOperations {
    #closing = false;
    #active = 0;
    #onDrained: (() => void) | null = null;
    readonly #pending = new Set<Promise<unknown>>();

    get closing(): boolean {
        return this.#closing;
    }

    stopAccepting(): void {
        this.#closing = true;
    }

    start(): void {
        this.#active++;
    }

    /** Общий обработчик для finally и обеих веток промиса. */
    readonly finish = (): void => {
        if (--this.#active === 0 && this.#onDrained) {
            this.#onDrained();
            this.#onDrained = null;
        }
    };

    /** Учитывает разбор запроса или фоновую работу уже принятой доставки. */
    track<T>(promise: Promise<T>): Promise<T> {
        this.#pending.add(promise);
        const forget = (): void => {
            this.#pending.delete(promise);
        };
        void promise.then(forget, forget);
        return promise;
    }

    /**
     * Дожидается принятой работы после остановки входа. Принятая доставка
     * может добавить продолжение, например асинхронный responseCb.
     */
    async drain(): Promise<void> {
        while (this.#pending.size > 0 || this.#active > 0) {
            if (this.#pending.size > 0) {
                await Promise.allSettled([...this.#pending]);
            }
            if (this.#active > 0) {
                await new Promise<void>((resolve) => {
                    this.#onDrained = resolve;
                });
            }
        }
    }
}
