import type { ServerResponse } from 'node:http';

/** Отмена ожидания повтора при отключении клиента; создаётся только для ожидающих доставок. */
export class WebhookClientSignal {
    readonly #res: ServerResponse;
    readonly #abort = new AbortController();
    readonly #onClose = (): void => {
        if (!this.#res.writableEnded) {
            this.#abort.abort();
        }
    };

    constructor(res: ServerResponse) {
        this.#res = res;
        if (typeof res.once === 'function') {
            res.once('close', this.#onClose);
        }
        if (res.destroyed && !res.writableEnded) {
            this.#abort.abort();
        }
    }

    get signal(): AbortSignal {
        return this.#abort.signal;
    }

    dispose(): void {
        if (typeof this.#res.removeListener === 'function') {
            this.#res.removeListener('close', this.#onClose);
        }
    }
}
