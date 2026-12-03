/**
 * batch-конверт — одно HTTP-тело, несколько логических событий.
 * Подпись по конверту ДО разделения; события строго последовательно
 * (async setQueryData первого медленнее второго — порядок сохраняется);
 * per-event дедупликация (без подписи — хэш содержимого события, не конверта);
 * сбой одного события не останавливает остальные; HTTP-ответ один раз,
 * splitDelivery сам по себе ранний 200 не означает.
 */
import { Bot, EMetric } from '../../src';
import {
    BatchTestAdapter,
    TraceController,
    batchEnvelope,
    createMockReq,
    createMockRes,
    createTransportBot,
    failOnceInAdapter,
    resetTrace,
    setHandlerDelay,
    trace,
} from '../helpers/transportAdapters';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('batch-конверт', () => {
    let metricCalls: Array<{ name: string; value: unknown }>;

    beforeEach(() => {
        resetTrace();
        metricCalls = [];
        jest.restoreAllMocks();
    });

    function createBot(adapter: BatchTestAdapter, config?: Record<string, unknown>): Bot {
        const bot = createTransportBot(adapter, TraceController, config);
        bot.setLogger({
            error: () => {},
            warn: () => {},
            metric: (name: string, value: unknown) => {
                metricCalls.push({ name, value });
            },
        });
        return bot;
    }

    it('события обрабатываются строго последовательно: async-разбор первого медленнее второго', async () => {
        const adapter = new BatchTestAdapter();
        adapter.parseDelayMs = 120; // async setQueryData первого события
        const bot = createBot(adapter);
        const res = createMockRes();
        await bot.webhookHandle(
            createMockReq(
                batchEnvelope([
                    { id: 'e1', chatId: 1 },
                    { id: 'e2', chatId: 2 },
                    { id: 'e3', chatId: 3 },
                ]),
            ),
            res,
        );
        // Порядок старта/завершения строгий: e2 не стартует раньше конца e1.
        expect(trace).toEqual(['start:e1', 'end:e1', 'start:e2', 'end:e2', 'start:e3', 'end:e3']);
        expect(adapter.eventsSeen).toEqual(['e1', 'e2', 'e3']);
        expect(res.statusCode).toBe(200);
    });

    it('сбой среднего события не останавливает соседние; ответ — сигнал повтора (500)', async () => {
        const adapter = new BatchTestAdapter();
        failOnceInAdapter(adapter.failures, 'e2');
        const bot = createBot(adapter);
        const res = createMockRes();
        await bot.webhookHandle(
            createMockReq(batchEnvelope([{ id: 'e1' }, { id: 'e2' }, { id: 'e3' }])),
            res,
        );
        // end:e2 пишется до сбоя getContent: трассировка фиксирует выполнение,
        // а сбой возникает на этапе формирования ответа адаптером.
        expect(trace).toEqual(['start:e1', 'end:e1', 'start:e2', 'end:e2', 'start:e3', 'end:e3']);
        expect(res.statusCode).toBe(500);
        expect(metricCalls.some((m) => m.name === EMetric.TURN_BATCH_FAILED)).toBe(true);
    });

    it.each([false, true])(
        'отказ дедупликации одного события не прерывает пачку (ранний ack: %s)',
        async (earlyAck) => {
            const adapter = new BatchTestAdapter();
            if (earlyAck) {
                adapter.envelopeAck = { when: 'now', body: 'accepted' };
            }
            const bot = createBot(adapter);
            const first = { platform: adapter.platformName, key: 'e1' };
            const third = { platform: adapter.platformName, key: 'e3' };
            const finish = jest.fn();
            const acceptEvent = jest
                .fn()
                .mockReturnValueOnce(first)
                .mockRejectedValueOnce(new Error('временный отказ провайдера'))
                .mockReturnValueOnce(third);
            bot.setCoordination({
                deliveryDedup: {
                    accept: () => null,
                    acceptEvent,
                    finish,
                    setDeliveryAck: () => {},
                },
            });
            const res = createMockRes();
            try {
                await bot.webhookHandle(
                    createMockReq(batchEnvelope([{ id: 'e1' }, { id: 'e2' }, { id: 'e3' }])),
                    res,
                );
                expect(trace).toEqual(['start:e1', 'end:e1', 'start:e3', 'end:e3']);
                expect(acceptEvent).toHaveBeenCalledTimes(3);
                expect(finish).toHaveBeenCalledWith(first, true);
                expect(finish).toHaveBeenCalledWith(third, true);
                expect(finish).not.toHaveBeenCalledWith(null, false);
                expect(res.statusCode).toBe(earlyAck ? 200 : 500);
                expect(res.ends).toEqual([earlyAck ? 'accepted' : 'Internal Server Error']);
                expect(
                    metricCalls.filter((m) => m.name === EMetric.TURN_BATCH_FAILED),
                ).toHaveLength(1);
            } finally {
                await bot.close();
            }
        },
    );

    it('некорректное событие (BotBadRequestError) считается обработанным: 200 без сигнала повтора', async () => {
        const adapter = new BatchTestAdapter();
        // Разбор битого события завершается отказом адаптера (setQueryData → false):
        // повтор бесполезен, доставка помечается обработанной, соседние не трогаются
        adapter.parseFailures.add('broken');
        const bot = createBot(adapter);
        const res = createMockRes();
        await bot.webhookHandle(
            createMockReq(batchEnvelope([{ id: 'ok-1' }, { id: 'broken' }, { id: 'ok-2' }])),
            res,
        );
        expect(adapter.eventsSeen).toEqual(['ok-1', 'ok-2']);
        // 200: событие не временная ошибка — платформе повтор не нужен
        expect(res.statusCode).toBe(200);
        expect(metricCalls.some((m) => m.name === EMetric.TURN_BATCH_FAILED)).toBe(false);
        await bot.close();
    });

    it('повтор всей пачки: успешные события пропущены по per-event дедупликации, упавшее обработано заново', async () => {
        const adapter = new BatchTestAdapter();
        failOnceInAdapter(adapter.failures, 'e2');
        const bot = createBot(adapter);
        const body = batchEnvelope([{ id: 'e1' }, { id: 'e2' }, { id: 'e3' }]);
        const res1 = createMockRes();
        await bot.webhookHandle(createMockReq(body), res1);
        expect(res1.statusCode).toBe(500);
        expect(adapter.eventsSeen).toEqual(['e1', 'e2', 'e3']);

        // Повтор всего конверта должен обработать только событие со сбоем.
        const res2 = createMockRes();
        await bot.webhookHandle(createMockReq(body), res2);
        expect(adapter.eventsSeen).toEqual(['e1', 'e2', 'e3', 'e2']);
        expect(res2.statusCode).toBe(200);
    });

    it('без подписи разные события одного конверта не коллидуют в дедупликации', async () => {
        const adapter = new BatchTestAdapter();
        const bot = createBot(adapter);
        const res = createMockRes();
        // У событий один конверт (rawBody), но разные содержимые: если бы ключ
        // строился по хэшу HTTP-тела, e2 и e3 приняли бы за повторы e1.
        await bot.webhookHandle(
            createMockReq(batchEnvelope([{ id: 'a' }, { id: 'b' }, { id: 'c' }])),
            res,
        );
        expect(adapter.eventsSeen).toEqual(['a', 'b', 'c']);
        expect(res.statusCode).toBe(200);
    });

    it('служебное событие (sendInInit) пропускается, соседние обрабатываются', async () => {
        const adapter = new BatchTestAdapter();
        const bot = createBot(adapter);
        const res = createMockRes();
        await bot.webhookHandle(
            createMockReq(batchEnvelope([{ id: 's1', kind: 'service' }, { id: 'm1' }])),
            res,
        );
        expect(adapter.eventsSeen).toEqual(['s1', 'm1']);
        expect(trace).toEqual(['start:m1', 'end:m1']);
        expect(res.statusCode).toBe(200);
    });

    it('ack конверта "now" отправляется сразу, per-event ackEarly для HTTP не используется', async () => {
        const adapter = new BatchTestAdapter();
        adapter.envelopeAck = { when: 'now', body: { envelope: true } };
        adapter.eventAckEarly = { when: 'now', body: { perEvent: true } };
        const bot = createBot(adapter);
        const res = createMockRes();
        await bot.webhookHandle(createMockReq(batchEnvelope([{ id: 'e1' }, { id: 'e2' }])), res);
        expect(res.ends).toHaveLength(1);
        expect(res.ends[0]).toBe(JSON.stringify({ envelope: true }));
    });

    it('ack конверта "deadline" подтверждает приём до завершения обработки пачки', async () => {
        const adapter = new BatchTestAdapter();
        adapter.envelopeAck = { when: 'deadline', body: { envelope: true } };
        setHandlerDelay(300);
        const bot = createBot(adapter, { webhookAckTimeout: 300 });
        const res = createMockRes();
        const handled = bot.webhookHandle(
            createMockReq(batchEnvelope([{ id: 'e1' }, { id: 'e2' }])),
            res,
        );
        // Целевой момент ~225 мс: ack ушёл до завершения пачки (~600 мс).
        await sleep(300);
        expect(res.ends).toHaveLength(1);
        expect(res.ends[0]).toBe(JSON.stringify({ envelope: true }));
        await handled;
        expect(res.ends).toHaveLength(1);
    });

    it('splitDelivery без ack — раннего 200 нет: ответ после всей пачки', async () => {
        const adapter = new BatchTestAdapter();
        setHandlerDelay(80);
        const bot = createBot(adapter, { webhookAckTimeout: 100 });
        const res = createMockRes();
        const startedAt = Date.now();
        await bot.webhookHandle(createMockReq(batchEnvelope([{ id: 'e1' }, { id: 'e2' }])), res);
        expect(res.ends).toHaveLength(1);
        expect(res.ends[0]).toBe('ok');
        // splitDelivery сам по себе ранний 200 не означает: ответ после
        // обработки обеих пачек (160 мс), а не по дедлайну 100 мс.
        expect(Date.now() - startedAt).toBeGreaterThanOrEqual(160);
    });

    it('адаптер переопределяет ответ при частичном отказе (сознательный отказ от повтора)', async () => {
        const adapter = new BatchTestAdapter();
        failOnceInAdapter(adapter.failures, 'e2');
        adapter.refusalOverride = { statusCode: 200, body: 'ok' };
        const bot = createBot(adapter);
        const res = createMockRes();
        await bot.webhookHandle(createMockReq(batchEnvelope([{ id: 'e1' }, { id: 'e2' }])), res);
        expect(res.statusCode).toBe(200);
        expect(res.ends[0]).toBe('ok');
    });

    it('пустая пачка получает пустое подтверждение', async () => {
        const adapter = new BatchTestAdapter();
        const bot = createBot(adapter);
        const res = createMockRes();
        await bot.webhookHandle(createMockReq(batchEnvelope([])), res);
        expect(res.statusCode).toBe(200);
        expect(res.ends).toEqual(['ok']);
        expect(adapter.eventsSeen).toEqual([]);
    });

    it('событие-не-объект пропускается без остановки пачки', async () => {
        const adapter = new BatchTestAdapter();
        const bot = createBot(adapter);
        const res = createMockRes();
        await bot.webhookHandle(
            createMockReq(JSON.stringify({ envelope: 'batch-1', events: [42, { id: 'e1' }] })),
            res,
        );
        expect(adapter.eventsSeen).toEqual(['e1']);
        expect(res.statusCode).toBe(200);
    });
});
