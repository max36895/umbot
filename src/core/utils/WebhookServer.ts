import type { IncomingMessage, ServerResponse, Server } from 'node:http';
import type { AppContext } from '../AppContext';
import type { TBotResponseCb } from '../interfaces/IBot';
import type { ShutdownSignals } from './ShutdownSignals';

/**
 * Обработчик webhook-запроса (в `Bot` это `webhookHandle`).
 * Создаётся один раз при создании `WebhookServer` — не на каждый запрос.
 */
export type TWebhookHandler = (
    req: IncomingMessage,
    res: ServerResponse,
    responseCb?: TBotResponseCb,
) => Promise<void>;

/**
 * Встроенный HTTP-сервер для приёма webhook-запросов от платформ.
 *
 * Сервер на нативном `http.createServer`: маршрут `GET /health` для проверки
 * живости, всё остальное уходит в обработчик вебхука. Перед запуском предупреждает
 * о небезопасных настройках.
 *
 * Внутренний класс ядра: вызывается из `Bot.start`/`Bot.close`.
 * Создаётся лениво — serverless-бот без встроенного сервера за него не платит.
 * @internal
 */
export class WebhookServer {
    readonly #appContext: AppContext;
    readonly #handler: TWebhookHandler;
    readonly #signals: ShutdownSignals;

    /**
     * Экземпляр HTTP-сервера
     */
    #serverInst: Server | undefined;

    constructor(appContext: AppContext, handler: TWebhookHandler, signals: ShutdownSignals) {
        this.#appContext = appContext;
        this.#handler = handler;
        this.#signals = signals;
    }

    /**
     * Запускает HTTP-сервер на указанном хосте и порте. Повторный вызов закрывает
     * прежний сервер.
     * @param hostname Имя хоста
     * @param port Порт
     * @param responseCb Пользовательская обработка ответа платформе
     * @returns Экземпляр http.Server для управления сервером
     */
    start(hostname: string, port: number, responseCb?: TBotResponseCb): Server {
        if (this.#serverInst) {
            const previous = this.#serverInst;
            previous.close();
            previous.closeIdleConnections();
            this.#serverInst = undefined;
        }

        this.#warnOnInsecureStart(hostname);

        // node:http подключается при запуске сервера: боту со своим сервером и в serverless он не нужен.
        const { createServer } = require('node:http') as typeof import('node:http');
        this.#serverInst = createServer(
            async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
                if (req.method === 'GET' && req.url === '/health') {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ status: 'ok', timestamp: Date.now() }));
                    return;
                }
                const handled = this.#handler(req, res, responseCb);
                // Отклонение промиса обработчика без .catch() — unhandled rejection
                // и падение процесса: гасим в лог, соединение закрывает Node.
                handled.catch((error: unknown) => {
                    this.#appContext.logError(
                        'Bot:start(): webhook-обработчик завершился необработанной ошибкой.',
                        { error },
                    );
                });
            },
        );

        this.#serverInst.on('error', (err: NodeJS.ErrnoException) => {
            this.#appContext.logError(
                `Bot:start(): Ошибка HTTP-сервера на ${hostname}:${port}: ${err.message}`,
                { error: err, code: err.code },
            );
        });

        this.#serverInst.listen(port, hostname, () => {
            this.#appContext.log(`Server running at http://${hostname}:${port}/`);
        });
        this.#signals.ensure();

        return this.#serverInst;
    }

    /**
     * Закрывает HTTP-сервер: `server.close()` вызывается синхронно, до первого
     * await у вызывающего, — сервер перестаёт принимать соединения сразу, даже
     * если вызывающий не ждёт возвращённый промис. Idle keep-alive соединения
     * закрываются отдельно: иначе `close()` ждёт их до keepAliveTimeout.
     * Без запущенного сервера возвращает `undefined`.
     * @returns Промис завершения закрытия (сервер отпустил сокеты)
     */
    close(): Promise<void> | undefined {
        if (!this.#serverInst) {
            return undefined;
        }
        const server = this.#serverInst;
        this.#serverInst = undefined;
        return new Promise<void>((resolve) => {
            server.close(() => resolve());
            server.closeIdleConnections();
        });
    }

    /**
     * Предупреждает о небезопасных настройках вебхука при старте сервера.
     *
     * Проверяет и сообщает (logWarn, не блокируя запуск):
     * 1. Режим `dev` — проверка регулярных выражений на ReDoS выполняется всегда;
     *    в dev/prod опасные выражения только логируются (error без re2 / warn с re2),
     *    но не отклоняются, а входной текст контролирует пользователь бота.
     *    В продакшене используйте `setAppMode('strict_prod')`, где опасные
     *    выражения отклоняются.
     * 2. Платформы без включённой проверки подписи и адаптеры, которые не заявляют
     *    встроенную проверку источника вебхука. Внешняя защита определяется настройками
     *    развёртывания и серверу неизвестна.
     * 3. Прослушивание всех интерфейсов (`0.0.0.0`) — вебхук доступен из
     *    всей сети; убедитесь, что перед ним стоит reverse proxy.
     *
     * Вызывается один раз из {@link start} до `listen` — предупреждения видны
     * в логе до приёма первого запроса.
     * @param hostname Хост, на котором слушает сервер
     */
    #warnOnInsecureStart(hostname: string): void {
        if (this.#appContext.appMode === 'dev') {
            this.#appContext.logWarn(
                'Bot:start(): Приложение запущено в режиме dev. Проверка регулярных выражений ' +
                    'на ReDoS выполняется, но опасные выражения только логируются (без отклонения), ' +
                    'а подробные логи и отладочная информация доступны всем, кто знает URL вебхука. ' +
                    'Для продакшена вызовите setAppMode("strict_prod") или запустите процесс с NODE_ENV=production — ' +
                    'там опасные выражения отклоняются.',
            );
        }
        const insecurePlatforms: string[] = [];
        const platformsWithoutDeclaredVerification: string[] = [];
        for (const platformName in this.#appContext.platforms) {
            const adapter = this.#appContext.platforms[platformName];
            if (!adapter) {
                continue;
            }
            const hasSignature = adapter.isSignatureSupported
                ? adapter.isSignatureSupported()
                : Boolean(adapter.signatureName) ||
                  typeof adapter.isSignatureCheckEnabled === 'function';
            if (!hasSignature) {
                platformsWithoutDeclaredVerification.push(platformName);
                continue;
            }
            const enabled = adapter.isSignatureCheckEnabled
                ? adapter.isSignatureCheckEnabled()
                : Boolean(this.#appContext.appConfig.tokens[platformName]?.token);
            if (!enabled) {
                insecurePlatforms.push(platformName);
            }
        }
        if (insecurePlatforms.length) {
            this.#appContext.logWarn(
                `Bot:start(): Вебхук принимает запросы платформ [${insecurePlatforms.join(
                    ', ',
                )}] БЕЗ проверки подписи: проверка выключена или секрет вебхука не настроен. ` +
                    'Любой, кто знает URL вебхука, может отправлять поддельные запросы. ' +
                    'Для Telegram/MAX выполните `npx umbot webhook <telegram|max> <https-url>` ' +
                    '(секрет попадёт в .env как TELEGRAM_WEBHOOK_SECRET/MAX_WEBHOOK_SECRET) ' +
                    'или задайте tokens.<platform>.webhookSecret; для VK — VK_SECRET_KEY, ' +
                    'для Viber — токен в ViberAdapter(token), для Маруси — опция ' +
                    'marusia_verify_signature у адаптера и tokens.marusia.webhookSecret.',
                undefined,
                { stderr: true },
            );
        }
        if (platformsWithoutDeclaredVerification.length) {
            this.#appContext.logWarn(
                `Bot:start(): Адаптеры платформ [${platformsWithoutDeclaredVerification.join(
                    ', ',
                )}] не заявляют встроенной проверки источника вебхука. ` +
                    'Секрет одной платформы защищает только её запросы. ' +
                    'Для открытого входа оставьте на этих платформах только публичные сценарии ' +
                    'или проверьте источник запроса на шлюзе до передачи боту. ' +
                    'Для доступа к личным данным и привилегированным действиям проверяйте права подтверждённого пользователя.',
                undefined,
                { stderr: true },
            );
        }
        if (hostname === '0.0.0.0' || hostname === '::') {
            this.#appContext.logWarn(
                'Bot:start(): Сервер слушает все сетевые интерфейсы (0.0.0.0). ' +
                    'Убедитесь, что вебхук закрыт reverse proxy с ограничением доступа.',
                undefined,
                { stderr: true },
            );
        }
    }
}
