import type { THttpClient } from '../../core/interfaces/IAppContext';

/** У HTTP-клиента есть собственная политика повтора 429. */
export const RETRY_CLIENT_MARKER = Symbol('outboundRetry');

export type TRetryWrappedClient = THttpClient & { [RETRY_CLIENT_MARKER]?: true };

/** Ответы 429 с исчерпанной политикой повтора, включая ответы через обёртки клиента. */
export const handledRateLimitResponses = new WeakSet<Response>();
