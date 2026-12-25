import type { Bot, IWebhookEventOptions, IWebhookEventResult } from './Bot';
import type { IBotTestOutgoingRequest } from './BotTest';
import type { THttpClient } from './interfaces/IAppContext';
import { withHttpCapture } from './utils/testHttp';

/**
 * Обезличенное входящее событие сценария. Актор, чат и ID доставки задаются
 * native-полями `body`, поэтому callback и повтор проходят настоящий адаптер.
 * @example
 * ```ts
 * const step: IReplayStep = { name: 'начало', body: { update_id: 1, message: {} } };
 * ```
 */
export interface IReplayStep {
    /** Имя шага в отчёте и ошибках */
    readonly name: string;
    /** Исходное тело webhook; используйте только вымышленные идентификаторы и тексты */
    readonly body: string | object | null;
    /** Заголовки запроса; секреты заменяйте тестовыми значениями */
    readonly headers?: Record<string, unknown>;
    /** IP тестового клиента для middleware */
    readonly clientIp?: string;
    /** Метод и URL для ingress; без опций используется JSON-путь */
    readonly request?: IWebhookEventOptions;
}

/**
 * Ответ webhook и исходящие HTTP-вызовы одного шага replay.
 * @example
 * ```ts
 * declare const result: IReplayResult;
 * console.log(result.response.statusCode, result.outgoing.length);
 * ```
 */
export interface IReplayResult {
    /** Имя входящего шага */
    readonly name: string;
    /** HTTP-ответ webhook, включая отрицательные ответы */
    readonly response: IWebhookEventResult;
    /** Исходящие запросы шага, в порядке вызова */
    readonly outgoing: IBotTestOutgoingRequest[];
}

/**
 * Управление ответами API, часами и проверками replay без зависимости от Jest.
 * @example
 * ```ts
 * const options: IReplayOptions = {
 *     httpClient: async () => new Response('{"ok":true,"result":{}}'),
 *     afterStep: (result) => { console.log(result.name); },
 * };
 * ```
 */
export interface IReplayOptions {
    /** Клиент-заглушка с ответами API; не передавайте реальный fetch */
    readonly httpClient: THttpClient;
    /** Подготовка шага: например, перевод fake clock тестового раннера */
    readonly beforeStep?: (step: IReplayStep, index: number) => void | Promise<void>;
    /** Проверка ответа, хранилища и прикладных эффектов до следующего шага */
    readonly afterStep?: (result: IReplayResult, index: number) => void | Promise<void>;
}

/**
 * Последовательно воспроизводит webhook-сценарий на отдельном тестовом Bot.
 *
 * Использует публичный `webhookEvent`: подпись, дедупликация, разговорное состояние
 * и native callback проходят тот же путь, что в приложении. Ответы API задаёт
 * вызывающий код; отрицательные HTTP-ответы сохраняются для проверок. Исходящие
 * вызовы через глобальный fetch мимо `appContext.httpClient` не перехватываются.
 *
 * Клиент восстанавливается при ошибке обработки или assertion. Для независимых
 * сценариев создавайте новый Bot; его настройка и `close()` остаются у теста.
 * Результат содержит исходные URL/заголовки: используйте только тестовые секреты
 * и обезличенные payload. Это deterministic replay, а не оценка ответов LLM.
 *
 * @param bot Отдельный Bot с адаптерами и логикой приложения
 * @param steps Последовательность входящих событий без токенов и персональных данных
 * @param options Ответы API, управление часами и проверки каждого шага
 * @returns Ответы и исходящие запросы всех шагов
 * @example
 * ```ts
 * import { replayConversation } from 'umbot/test';
 * declare const bot: Bot;
 * declare const fixture: IReplayStep[];
 * const results = await replayConversation(bot, fixture, {
 *     httpClient: async () => new Response('{"ok":true,"result":{}}'),
 * });
 * console.log(results.map((step) => step.response.statusCode));
 * ```
 */
export async function replayConversation(
    bot: Bot,
    steps: readonly IReplayStep[],
    options: IReplayOptions,
): Promise<IReplayResult[]> {
    const results: IReplayResult[] = [];
    const outgoing: IBotTestOutgoingRequest[] = [];
    return withHttpCapture(bot.getAppContext(), outgoing, options.httpClient, async () => {
        for (const [index, step] of steps.entries()) {
            try {
                await options.beforeStep?.(step, index);
                const response = await bot.webhookEvent(
                    step.body,
                    step.headers,
                    step.clientIp,
                    step.request,
                );
                const result: IReplayResult = {
                    name: step.name,
                    response,
                    outgoing: outgoing.splice(0),
                };
                results.push(result);
                await options.afterStep?.(result, index);
            } catch (cause) {
                throw new Error(`replayConversation: шаг ${index + 1} «${step.name}».`, { cause });
            }
        }
        return results;
    });
}
