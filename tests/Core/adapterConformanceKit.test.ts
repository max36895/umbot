/**
 * Набор проверок — позитивные прогоны и отрицательные проверки:
 * заведомо сломанный адаптер обязан провалить соответствующий сценарий
 * (иначе kit не доказывает соответствие, а просто всё одобряет).
 */
import { runAdapterConformance } from '../../src/test';
import type { IConformanceReport } from '../../src/test';
import { MarusiaAdapter, MaxAdapter, TelegramAdapter, VkAdapter } from '../../src/plugins';
import { BasePlatformAdapter } from '../../src/plugins';
import { AppContext, BotController } from '../../src';
import type { TConformanceScenario } from '../../src/test';
import type { IIngressRequest, IIngressResult, IPlatformAdapter } from '../../src';
import { BatchTestAdapter } from '../helpers/transportAdapters';

/** Тело Telegram-апдейта — фикстура реального встроенного адаптера. */
function tgUpdate(updateId: number, chatId = 42): string {
    return JSON.stringify({
        update_id: updateId,
        message: {
            message_id: updateId,
            from: { id: chatId },
            chat: { id: chatId, type: 'private' },
            date: 1,
            text: `msg-${updateId}`,
        },
    });
}

/** Минимальный корректный адаптер: парсит { message: { text, chat } }. */
class GoodAdapter extends BasePlatformAdapter {
    platformName = 'kitgood';

    isPlatformOnQuery(query: unknown): boolean {
        return typeof query === 'object' && query !== null && 'message' in query;
    }

    getDeliveryId(query: unknown): string | null {
        const id = (query as { update_id?: number }).update_id;
        return id === undefined ? null : String(id);
    }

    setQueryData(query: unknown, controller: BotController): boolean {
        const update = query as {
            update_id?: number;
            message?: { text?: string; chat?: { id?: number } };
        };
        if (update.message === undefined) {
            return false;
        }
        controller.userId = String(update.message.chat?.id ?? '');
        controller.userCommand = update.message.text ?? '';
        controller.text = update.message.text ?? '';
        controller.skipAutoReply = true;
        return true;
    }

    async getContent(): Promise<string> {
        return 'ok';
    }
}

/** Сломанный адаптер: setQueryData всегда false → запрос не разбирается. */
class BadParseAdapter extends GoodAdapter {
    platformName = 'kitbadparse';

    setQueryData(): boolean {
        return false;
    }
}

/** Сломанный адаптер: распознаёт любой запрос, включая посторонние. */
class BadDetectAdapter extends GoodAdapter {
    platformName = 'kitbaddetect';

    isPlatformOnQuery(): boolean {
        return true;
    }
}

/** Сломанный адаптер: разбирает запрос, но не заполняет userId. */
class NoUserAdapter extends GoodAdapter {
    platformName = 'kitnouser';

    setQueryData(query: unknown, controller: BotController): boolean {
        const ok = super.setQueryData(query, controller);
        controller.userId = null;
        return ok;
    }
}

/** Адаптер без getDeliveryId: дедупликация недоступна по построению. */
class NoDedupAdapter extends BasePlatformAdapter {
    platformName = 'kitnodedup';

    isPlatformOnQuery(query: unknown): boolean {
        return typeof query === 'object' && query !== null && 'message' in query;
    }

    setQueryData(query: unknown, controller: BotController): boolean {
        const update = query as { message?: { text?: string; chat?: { id?: number } } };
        if (update.message === undefined) {
            return false;
        }
        controller.userId = String(update.message.chat?.id ?? '');
        controller.userCommand = update.message.text ?? '';
        controller.skipAutoReply = true;
        return true;
    }

    async getContent(): Promise<string> {
        return 'ok';
    }
}

/** Корректный batch-адаптер с устойчивыми идентификаторами событий. */
class GoodBatchAdapter extends BasePlatformAdapter {
    platformName = 'kitgoodbatch';

    getDeliveryId(query: unknown): string | null {
        const id = (query as { id?: string }).id;
        return id === undefined ? null : id;
    }

    isPlatformOnQuery(query: unknown): boolean {
        return typeof query === 'object' && query !== null && 'envelope' in query;
    }

    splitDelivery(query: unknown): unknown[] {
        return (query as { events: unknown[] }).events;
    }

    setQueryData(query: unknown, controller: BotController): boolean {
        const event = query as { id?: string };
        if (event.id === undefined) {
            return false;
        }
        controller.userId = String(event.id);
        controller.userCommand = String(event.id);
        controller.skipAutoReply = true;
        return true;
    }

    async getContent(): Promise<string> {
        return 'ok';
    }
}

/** Сломанный batch-адаптер: без per-event ID повтор конверта дублирует события. */
class BrokenBatchAdapter extends BasePlatformAdapter {
    platformName = 'kitbadbatch';
    readonly runs: string[] = [];

    #counter = 0;
    isSignatureCheckEnabled(): boolean {
        return true;
    }
    getDeliveryId(): string {
        return String(this.#counter++);
    }

    isPlatformOnQuery(query: unknown): boolean {
        return typeof query === 'object' && query !== null && 'envelope' in query;
    }

    splitDelivery(query: unknown): unknown[] {
        return (query as { events: unknown[] }).events;
    }

    setQueryData(query: unknown, controller: BotController): boolean {
        const event = query as { id?: string };
        if (event.id === undefined) {
            return false;
        }
        this.runs.push(String(event.id));
        controller.userId = String(event.id);
        controller.userCommand = String(event.id);
        controller.skipAutoReply = true;
        return true;
    }

    async getContent(): Promise<string> {
        return 'ok';
    }
}

function textFixture(): { body: string; headers?: Record<string, string> } {
    return { body: tgUpdate(1) };
}

function scenariosOf(
    report: IConformanceReport,
    field: 'passed' | 'skipped',
): TConformanceScenario[] {
    return report[field].map((item) => (typeof item === 'string' ? item : item.scenario));
}

async function checkDuplicateFixture<TQuery>(adapter: IPlatformAdapter<TQuery>): Promise<void> {
    const scenarios = ['duplicate-delivery', 'duplicate-in-flight', 'duplicate-takeover'] as const;
    const body = JSON.stringify(adapter.getQueryExample('помощь', '42', 1, {}));
    const report = await runAdapterConformance({
        adapter,
        fixtures: { text: { body } },
        scenarios,
    });
    expect(report.failed).toEqual([]);
    expect(scenariosOf(report, 'passed')).toEqual(expect.arrayContaining(scenarios));
}

describe('Набор проверок адаптеров', () => {
    it.each([false, true])(
        'проверяет обнаружение и ingress только после init: ingress=%s',
        async (ingress) => {
            class InitDependentAdapter extends GoodAdapter {
                #initialized = false;

                init(context: AppContext): void {
                    super.init(context);
                    this.#initialized = true;
                }

                isPlatformOnQuery(query: unknown): boolean {
                    return this.#initialized && super.isPlatformOnQuery(query);
                }
            }
            class InitDependentIngress extends InitDependentAdapter {
                handleIngress(request: IIngressRequest): IIngressResult | null {
                    const query: unknown = JSON.parse(
                        new URLSearchParams(request.rawBody).get('payload') ?? '{}',
                    );
                    return this.isPlatformOnQuery(query) ? { query: query as object } : null;
                }

                getAckDeadline(): number {
                    return 1000;
                }

                getResponseTimeout(): number | null {
                    if (!this.appContext) {
                        throw new Error('getResponseTimeout требует init');
                    }
                    return null;
                }
            }
            const Adapter = ingress ? InitDependentIngress : InitDependentAdapter;
            const report = await runAdapterConformance({
                adapter: new Adapter(),
                createAdapter: () => new Adapter(),
                fixtures: {
                    text: ingress
                        ? { body: new URLSearchParams({ payload: tgUpdate(1) }).toString() }
                        : textFixture(),
                },
                scenarios: ingress
                    ? ['platform-detection', 'ack-queue-modes']
                    : ['platform-detection'],
            });
            expect(report.failed).toEqual([]);
            expect(report.skipped).toEqual([]);
        },
    );

    it('проверяет поддержку подписи после init, не пропуская применимый сценарий', async () => {
        class InitDependentSignature extends GoodAdapter {
            isSignatureSupported(): boolean {
                return Boolean(this.appContext);
            }

            isCorrectQuery(_query: unknown, headers?: Record<string, unknown>): boolean {
                return headers?.['x-kit-secret'] === 'test-secret';
            }
        }
        const report = await runAdapterConformance({
            adapter: new InitDependentSignature(),
            createAdapter: () => new InitDependentSignature(),
            fixtures: {
                text: { ...textFixture(), headers: { 'x-kit-secret': 'test-secret' } },
                badSignature: { ...textFixture(), headers: { 'x-kit-secret': 'bad' } },
            },
            scenarios: ['signature'],
        });
        expect(report.failed).toEqual([]);
        expect(report.passed).toEqual(['signature']);
    });

    it.each([
        { scenarios: ['signature'] as TConformanceScenario[] },
        { scenarios: [] as TConformanceScenario[] },
    ])(
        'capabilities фиксирует включённую подпись после init экземпляра фабрики: %j',
        async ({ scenarios }) => {
            const destroyed = jest.fn();
            class ConfiguredTelegram extends TelegramAdapter {
                init(context: AppContext): void {
                    super.init(context);
                    context.appConfig.tokens.telegram!.webhookSecret = 'test-secret';
                }

                destroy(): void {
                    destroyed();
                    delete this.appContext!.appConfig.tokens.telegram!.webhookSecret;
                }
            }
            const body = tgUpdate(1);
            const report = await runAdapterConformance({
                adapter: new ConfiguredTelegram('test-token'),
                createAdapter: () => new ConfiguredTelegram('test-token'),
                fixtures: {
                    text: { body, headers: { 'x-telegram-bot-api-secret-token': 'test-secret' } },
                    badSignature: { body, headers: { 'x-telegram-bot-api-secret-token': 'bad' } },
                },
                scenarios,
            });
            expect(report.failed).toEqual([]);
            expect(report.capabilities.signatureCheckEnabled).toBe(true);
            expect(destroyed).toHaveBeenCalledTimes(1);
        },
    );
    it('проверяет частичный отказ, порядок async-разбора и close с остатком пачки', async () => {
        const report = await runAdapterConformance({
            adapter: new GoodBatchAdapter(),
            createAdapter: () => new GoodBatchAdapter(),
            fixtures: {
                text: textFixture(),
                batch: {
                    envelope: {
                        body: JSON.stringify({
                            envelope: 'batch',
                            events: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
                        }),
                    },
                    eventCount: 3,
                },
            },
            scenarios: ['batch-retry', 'batch-order', 'shutdown-batch'],
        });
        expect(report.failed).toEqual([]);
        expect(report.passed).toHaveLength(3);
    });
    it.each([
        { response: { statusCode: 503 }, ack: null },
        { response: { statusCode: 429 }, ack: null },
        { response: { statusCode: 503 }, ack: { when: 'now' as const, statusCode: 202, body: '' } },
        { response: null, ack: null },
        { response: {}, ack: null },
    ])('batch-retry учитывает протокольный ответ адаптера: %j', async ({ response, ack }) => {
        const refusal = jest.fn(() => response);
        const createAdapter = (): BatchTestAdapter => {
            const adapter = new BatchTestAdapter();
            adapter.getRetryResponse = refusal;
            adapter.envelopeAck = ack;
            return adapter;
        };
        const report = await runAdapterConformance({
            adapter: createAdapter(),
            createAdapter,
            fixtures: {
                text: textFixture(),
                batch: {
                    envelope: {
                        body: JSON.stringify({
                            envelope: 'batch',
                            events: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
                        }),
                    },
                    eventCount: 3,
                },
            },
            scenarios: ['batch-retry'],
        });
        expect(report.failed).toEqual([]);
        expect(report.passed).toEqual(['batch-retry']);
        expect(refusal).toHaveBeenCalledTimes(ack ? 0 : 1);
    });

    it('параллельные прогоны не разделяют контроллеры и счётчики', async () => {
        const reports = await Promise.all(
            [1, 2, 3].map(() =>
                runAdapterConformance({
                    adapter: new GoodAdapter(),
                    createAdapter: () => new GoodAdapter(),
                    fixtures: { text: textFixture() },
                    scenarios: ['private-text', 'shutdown-drain'],
                }),
            ),
        );
        expect(reports.map((report) => report.failed)).toEqual([[], [], []]);
    });
    it('корректный адаптер проходит применимые сценарии и даёт capabilities-отчёт', async () => {
        const adapter = new GoodAdapter();
        const report = await runAdapterConformance({
            adapter,
            fixtures: { text: textFixture() },
        });
        expect(report.failed).toEqual([]);
        expect(report.adapter).toBe('kitgood');
        const passed = scenariosOf(report, 'passed');
        expect(passed).toContain('platform-detection');
        expect(passed).toContain('private-text');
        expect(passed).toContain('duplicate-delivery');
        expect(passed).toContain('unsupported-ui');
        expect(passed).toContain('shutdown-drain');
        const skipped = scenariosOf(report, 'skipped');
        expect(skipped).toContain('signature');
        expect(skipped).toContain('batch');
        expect(skipped).toContain('service-events');
        expect(skipped).toContain('group-chat');
        expect(report.capabilities).toMatchObject({
            platformName: 'kitgood',
            hasHandleIngress: false,
            hasSplitDelivery: false,
            hasDeliveryId: true,
            ackDeadline: null,
        });
    });

    it('встроенный TelegramAdapter проходит kit на стандартных фикстурах', async () => {
        const report = await runAdapterConformance({
            adapter: new TelegramAdapter('kit-token'),
            fixtures: { text: textFixture() },
        });
        expect(report.failed).toEqual([]);
        const passed = scenariosOf(report, 'passed');
        expect(passed).toContain('private-text');
        expect(passed).toContain('duplicate-delivery');
        // Telegram заявляет подпись и editMessage: сетевые пути — live-прогон.
        const skipped = scenariosOf(report, 'skipped');
        expect(skipped).toContain('signature');
        expect(skipped).toContain('unsupported-ui');
    });

    it('встроенный VkAdapter проходит дедупликацию на собственном примере запроса', () =>
        checkDuplicateFixture(new VkAdapter()));

    it('встроенный MaxAdapter проходит дедупликацию на собственном примере запроса', () =>
        checkDuplicateFixture(new MaxAdapter()));

    it('встроенный MarusiaAdapter проходит разбор сообщения на собственном примере запроса', async () => {
        const adapter = new MarusiaAdapter();
        const report = await runAdapterConformance({
            adapter,
            fixtures: {
                text: { body: JSON.stringify(adapter.getQueryExample('помощь', '42', 1, {})) },
            },
            scenarios: ['platform-detection', 'private-text'],
        });
        expect(report.failed).toEqual([]);
        expect(scenariosOf(report, 'passed')).toEqual(['platform-detection', 'private-text']);
    });

    it('запросы можно ограничивать подмножеством сценариев', async () => {
        const report = await runAdapterConformance({
            adapter: new GoodAdapter(),
            fixtures: { text: textFixture() },
            scenarios: ['private-text'],
        });
        expect(report.failed).toEqual([]);
        expect(report.passed).toEqual(['private-text']);
        expect(report.skipped).toEqual([]);
    });

    it('адаптер с возвращающим false setQueryData проваливает private-text', async () => {
        const report = await runAdapterConformance({
            adapter: new BadParseAdapter(),
            fixtures: { text: textFixture() },
        });
        expect(report.passed).not.toContain('private-text');
        // Смежные сценарии (дедупликация, shutdown) падают по той же причине —
        // важно, что private-text провален и это видно в отчёте.
        expect(report.failed.map((item) => item.scenario)).toContain('private-text');
    });

    it('адаптер без userId проваливает private-text', async () => {
        const report = await runAdapterConformance({
            adapter: new NoUserAdapter(),
            fixtures: { text: textFixture() },
            scenarios: ['private-text'],
        });
        expect(report.failed.map((item) => item.scenario)).toContain('private-text');
    });

    it('адаптер, распознающий чужие запросы, проваливает platform-detection', async () => {
        const report = await runAdapterConformance({
            adapter: new BadDetectAdapter(),
            fixtures: { text: textFixture() },
            scenarios: ['platform-detection'],
        });
        expect(report.failed.map((item) => item.scenario)).toContain('platform-detection');
    });

    it('адаптер без getDeliveryId пропускает duplicate-delivery, а не проходит его', async () => {
        const report = await runAdapterConformance({
            adapter: new NoDedupAdapter(),
            fixtures: { text: textFixture() },
        });
        const skipped = scenariosOf(report, 'skipped');
        expect(skipped).toContain('duplicate-delivery');
        expect(report.passed).not.toContain('duplicate-delivery');
        expect(report.failed).toEqual([]);
    });

    it('корректный batch-адаптер проходит сценарий конверта с дедупликацией повтора', async () => {
        const adapter = new GoodBatchAdapter();
        const envelope = {
            body: JSON.stringify({ envelope: 'kit-batch', events: [{ id: 'a' }, { id: 'b' }] }),
        };
        const report = await runAdapterConformance({
            adapter,
            fixtures: { text: textFixture(), batch: { envelope, eventCount: 2 } },
            scenarios: ['batch'],
        });
        expect(report.failed).toEqual([]);
        expect(report.passed).toEqual(['batch']);
    });

    it('broken batch-адаптер, повторяющий события конверта, проваливает сценарий', async () => {
        const adapter = new BrokenBatchAdapter();
        // getDeliveryId меняется при каждом вызове: повтор не узнаётся,
        // конверт запускает логику заново — kit обязан это поймать.
        const envelope = {
            body: JSON.stringify({ envelope: 'kit-batch', events: [{ id: 'a' }, { id: 'b' }] }),
        };
        const report = await runAdapterConformance({
            adapter,
            fixtures: { text: textFixture(), batch: { envelope, eventCount: 2 } },
            scenarios: ['batch'],
        });
        expect(report.failed).toEqual([expect.objectContaining({ scenario: 'batch' })]);
        expect(adapter.runs).toEqual(['a', 'b', 'a', 'b']);
    });
});
