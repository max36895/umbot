/**
 * повторы доставки — ожидание исхода, takeover, отсутствие ложных ответов.
 * Исход определяет ответ повтора: успех → протокольное подтверждение;
 * сбой исходной → один из ожидающих обрабатывает заново; дедлайн не даёт отказа —
 * повтор дожидается исхода исходной обработки (ответ-отказ — только batch-путь,
 * см. batchDelivery.test.ts); отключение клиента освобождает ожидание.
 */
import { Bot } from '../../src';
import {
    AckTestAdapter,
    AckTraceController,
    ackUpdate,
    createMockReq,
    createMockRes,
    createTransportBot,
    failOnceInAdapter,
    resetTrace,
    setHandlerDelay,
    trace,
} from '../helpers/transportAdapters';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('повторы доставки (дедупликация)', () => {
    beforeEach(() => {
        resetTrace();
        jest.restoreAllMocks();
    });

    function createBot(adapter: AckTestAdapter): Bot {
        return createTransportBot(adapter, AckTraceController);
    }

    it.each(['HTTP', 'serverless'])(
        'дедуплицирует повтор между транспортами, первый вход %s',
        async (firstTransport) => {
            const bot = createBot(new AckTestAdapter());
            const body = ackUpdate(1);
            const sendHttp = async (): Promise<number> => {
                const response = createMockRes();
                await bot.webhookHandle(createMockReq(body), response);
                return response.statusCode;
            };
            const sendEvent = async (): Promise<number> =>
                (await bot.webhookEvent(body)).statusCode;
            try {
                const [first, retry] =
                    firstTransport === 'HTTP' ? [sendHttp, sendEvent] : [sendEvent, sendHttp];
                expect(await first()).toBe(200);
                expect(await retry()).toBe(200);
                expect(trace).toEqual(['start:1', 'end:1']);
            } finally {
                await bot.close();
            }
        },
    );

    it('исходная обработка успешна → повтор подтверждён 200 без повторной логики', async () => {
        const adapter = new AckTestAdapter();
        setHandlerDelay(50);
        const bot = createBot(adapter);
        const first = await bot.webhookEvent(ackUpdate(1), {});
        expect(first.statusCode).toBe(200);
        const duplicate = await bot.webhookEvent(ackUpdate(1), {});
        expect(duplicate.statusCode).toBe(200);
        expect(duplicate.body).toBe('ok');
        expect(trace).toEqual(['start:1', 'end:1']);
    });

    it('исходная обработка упала → ожидающий повтор обрабатывает доставку заново (takeover)', async () => {
        const adapter = new AckTestAdapter();
        setHandlerDelay(100);
        failOnceInAdapter(adapter.failures, '1');
        const bot = createBot(adapter);
        const first = bot.webhookEvent(ackUpdate(1), {});
        await sleep(20);
        // Повтор приходит, пока исходный ещё обрабатывается: ждёт его исхода,
        // после сбоя забирает обработку себе.
        const duplicate = await bot.webhookEvent(ackUpdate(1), {});
        const firstResult = await first;
        expect(firstResult.statusCode).toBe(500);
        expect(duplicate.statusCode).toBe(200);
        expect(trace).toEqual(['start:1', 'end:1', 'start:1', 'end:1']);
    });

    it('без разрешения ack повтор ждёт исходную обработку, даже после дедлайна', async () => {
        const adapter = new AckTestAdapter();
        adapter.protocolDeadline = 60; // бюджет ожидания повтора сужается до него
        setHandlerDelay(300);
        const bot = createBot(adapter);
        const first = bot.webhookEvent(ackUpdate(1), {});
        await sleep(10);
        const duplicate = await bot.webhookEvent(ackUpdate(1), {});
        // Исходная ещё работает, дедлайн протокола истёк, но без разрешённого ack
        // отказ не отправляется: повтор дожидается исхода и получает подтверждение.
        expect(duplicate.statusCode).toBe(200);
        expect(trace).toEqual(['start:1', 'end:1']);
        const firstResult = await first;
        expect(firstResult.statusCode).toBe(200);
        expect(trace).toEqual(['start:1', 'end:1']);
    });

    it('повтор дожидается исхода и получает протокольное подтверждение без повторной логики', async () => {
        const adapter = new AckTestAdapter();
        setHandlerDelay(100);
        const bot = createBot(adapter);
        const first = bot.webhookEvent(ackUpdate(1), {});
        await sleep(10);
        const duplicate = await bot.webhookEvent(ackUpdate(1), {});
        // Обработчик выполнен ровно один раз: повтор получил подтверждение исхода
        expect(duplicate.statusCode).toBe(200);
        expect(duplicate.body).toBe('ok');
        expect(trace).toEqual(['start:1', 'end:1']);
        await first;
    });

    it('отключение клиента освобождает ожидание повтора без ответа', async () => {
        const adapter = new AckTestAdapter();
        setHandlerDelay(300); // бюджет повтора — 30 с: ждём отключения, не тайм-аута
        const bot = createBot(adapter);
        const first = bot.webhookEvent(ackUpdate(1), {});
        await sleep(20);
        const res2 = createMockRes();
        const duplicate = bot.webhookHandle(createMockReq(ackUpdate(1)), res2);
        await sleep(20);
        // Клиент отключился, не дождавшись ответа: ожидание прекращается,
        // ответ не отправляется, исходный handler не отменяется.
        res2.emitter.emit('close');
        await duplicate;
        expect(res2.ends).toHaveLength(0);
        const firstResult = await first;
        expect(firstResult.statusCode).toBe(200);
        expect(trace).toEqual(['start:1', 'end:1']);
    });
});
