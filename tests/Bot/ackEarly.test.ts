/**
 * раннее HTTP-подтверждение (ackEarly) — разрешение всегда у адаптера,
 * для конкретного запроса. 'now' — сразу после разбора; 'deadline' — к целевому
 * моменту (дедлайн минус запас), с запасом на event loop; запоздавшее разрешение
 * — немедленно в пределах дедлайна; после дедлайна — успешный ack не отправляется.
 * Повтор доставки подтверждается сохранённым дескриптором исходной операции.
 */
import { Bot, EMetric } from '../../src';
import { AlisaAdapter } from '../../src/plugins';
import {
    AckTestAdapter,
    AckTraceController,
    ackUpdate,
    createMockReq,
    createMockRes,
    createTransportBot,
    resetTrace,
    setHandlerDelay,
    trace,
} from '../helpers/transportAdapters';

describe('раннее подтверждение ackEarly', () => {
    let metricCalls: Array<{ name: string; value: unknown }>;

    beforeEach(() => {
        resetTrace();
        metricCalls = [];
        jest.restoreAllMocks();
    });

    function createBot(adapter: AckTestAdapter, config?: Record<string, unknown>): Bot {
        const bot = createTransportBot(adapter, AckTraceController, config);
        bot.setLogger({
            error: () => {},
            warn: () => {},
            metric: (name: string, value: unknown) => {
                metricCalls.push({ name, value });
            },
        });
        return bot;
    }

    it("'now' — подтверждение уходит до завершения handler'а, turn продолжается", async () => {
        // Fake timers: под нагрузкой реальные паузы дают ложные падения сюиты.
        jest.useFakeTimers({ doNotFake: ['nextTick'] });
        try {
            const adapter = new AckTestAdapter();
            adapter.ackEarly = { when: 'now', body: { early: true } };
            setHandlerDelay(300);
            const bot = createBot(adapter);
            const res = createMockRes();
            const handled = bot.webhookHandle(createMockReq(ackUpdate(1)), res);
            // Ack уже отправлен, handler ещё работает.
            await jest.advanceTimersByTimeAsync(100);
            expect(res.writableEnded).toBe(true);
            expect(trace).toEqual(['start:1']);
            await jest.advanceTimersByTimeAsync(200);
            await handled;
            // Turn завершился после ack; HTTP-ответ ровно один.
            expect(trace).toEqual(['start:1', 'end:1']);
            expect(res.ends).toHaveLength(1);
            expect(res.ends[0]).toBe(JSON.stringify({ early: true }));
            expect(metricCalls.some((m) => m.name === EMetric.WEBHOOK_ACK_EARLY)).toBe(true);
        } finally {
            jest.useRealTimers();
        }
    });

    it("'deadline' с webhookAckTimeout — подтверждение к целевому моменту (дедлайн минус запас)", async () => {
        jest.useFakeTimers({ doNotFake: ['nextTick'] });
        try {
            const adapter = new AckTestAdapter();
            adapter.ackEarly = { when: 'deadline', body: { early: true } };
            setHandlerDelay(600);
            const bot = createBot(adapter, { webhookAckTimeout: 300 });
            const res = createMockRes();
            const handled = bot.webhookHandle(createMockReq(ackUpdate(1)), res);
            await jest.advanceTimersByTimeAsync(100);
            // До целевого момента (~300 - 75 = 225 мс) подтверждения нет.
            expect(res.writableEnded).toBe(false);
            // Ack пришёл в целевой момент: handler (600 мс) ещё не завершился.
            await jest.advanceTimersByTimeAsync(200);
            expect(res.writableEnded).toBe(true);
            expect(trace).toEqual(['start:1']);
            await jest.advanceTimersByTimeAsync(300);
            await handled;
            expect(trace).toEqual(['start:1', 'end:1']);
            expect(res.ends).toHaveLength(1);
            expect(res.ends[0]).toBe(JSON.stringify({ early: true }));
        } finally {
            jest.useRealTimers();
        }
    });

    it('разрешение появилось после целевого момента, но в пределах дедлайна — ack немедленно', async () => {
        jest.useFakeTimers({ doNotFake: ['nextTick'] });
        try {
            const adapter = new AckTestAdapter();
            adapter.ackEarly = { when: 'deadline', body: { early: true } };
            adapter.parseDelayMs = 800;
            const bot = createBot(adapter, { webhookAckTimeout: 1000 });
            const res = createMockRes();
            const handled = bot.webhookHandle(createMockReq(ackUpdate(1)), res);
            await jest.advanceTimersByTimeAsync(800);
            await handled;
            expect(res.ends).toEqual([JSON.stringify({ early: true })]);
            await bot.close();
        } finally {
            jest.useRealTimers();
        }
    });

    it('разрешение после дедлайна — успешный ack ради таймера не отправляется', async () => {
        const adapter = new AckTestAdapter();
        adapter.ackEarly = { when: 'deadline', body: { early: true } };
        adapter.parseDelayMs = 700; // дедлайн 500 прошёл
        const bot = createBot(adapter, { webhookAckTimeout: 500 });
        const res = createMockRes();
        await bot.webhookHandle(createMockReq(ackUpdate(1)), res);
        // Ответ один — результат turn'а, не подтверждение.
        expect(res.ends).toHaveLength(1);
        expect(res.ends[0]).toBe('ok');
        expect(metricCalls.some((m) => m.name === EMetric.WEBHOOK_ACK_BLOCKED)).toBe(true);
        expect(metricCalls.some((m) => m.name === EMetric.WEBHOOK_ACK_EARLY)).toBe(false);
    });

    it("'now' после дедлайна также не отправляется", async () => {
        const adapter = new AckTestAdapter();
        adapter.ackEarly = { when: 'now', body: { early: true } };
        adapter.parseDelayMs = 700;
        const bot = createBot(adapter, { webhookAckTimeout: 500 });
        const res = createMockRes();
        await bot.webhookHandle(createMockReq(ackUpdate(1)), res);
        expect(res.ends).toHaveLength(1);
        expect(res.ends[0]).toBe('ok');
    });

    it("'deadline' без дедлайна (конфиг и getAckDeadline не заданы) — ack невозможен", async () => {
        // Fake timers: под полной нагрузкой сюит реальные 50 мс гонки дают
        // редкие ложные падения; здесь тайминг не тестируется — только факт
        // отсутствия ack.
        jest.useFakeTimers({ doNotFake: ['nextTick'] });
        try {
            const adapter = new AckTestAdapter();
            adapter.ackEarly = { when: 'deadline', body: { early: true } };
            setHandlerDelay(50);
            const bot = createBot(adapter);
            const res = createMockRes();
            const handled = bot.webhookHandle(createMockReq(ackUpdate(1)), res);
            await jest.advanceTimersByTimeAsync(50);
            await handled;
            expect(res.ends).toHaveLength(1);
            expect(res.ends[0]).toBe('ok');
            expect(metricCalls.some((m) => m.name === EMetric.WEBHOOK_ACK_EARLY)).toBe(false);
        } finally {
            jest.useRealTimers();
        }
    });

    it('протокольный дедлайн <= 0 игнорируется: deadline-ack не отправляется', async () => {
        // Адаптер вернул 0 вместо null: толкование «срока нет», а не «немедленно».
        // Fake timers — по той же причине, что и в предыдущем тесте.
        jest.useFakeTimers({ doNotFake: ['nextTick'] });
        try {
            const adapter = new AckTestAdapter();
            adapter.ackEarly = { when: 'deadline', body: { early: true } };
            adapter.protocolDeadline = 0;
            setHandlerDelay(50);
            const bot = createBot(adapter);
            const res = createMockRes();
            const handled = bot.webhookHandle(createMockReq(ackUpdate(1)), res);
            await jest.advanceTimersByTimeAsync(50);
            await handled;
            // Ответ один — по завершении handler'а; раннего ack не было
            expect(res.ends).toHaveLength(1);
            expect(res.ends[0]).toBe('ok');
            expect(metricCalls.some((m) => m.name === EMetric.WEBHOOK_ACK_EARLY)).toBe(false);
        } finally {
            jest.useRealTimers();
        }
    });

    it('протокольный дедлайн адаптера работает без конфигурации', async () => {
        jest.useFakeTimers({ doNotFake: ['nextTick'] });
        try {
            const adapter = new AckTestAdapter();
            adapter.ackEarly = { when: 'deadline', body: { early: true } };
            adapter.protocolDeadline = 300;
            setHandlerDelay(600);
            const bot = createBot(adapter);
            const res = createMockRes();
            const handled = bot.webhookHandle(createMockReq(ackUpdate(1)), res);
            // Целевой момент ~225 мс: ack ушёл раньше конца handler'а (600 мс).
            await jest.advanceTimersByTimeAsync(300);
            expect(res.ends).toHaveLength(1);
            expect(res.ends[0]).toBe(JSON.stringify({ early: true }));
            await jest.advanceTimersByTimeAsync(300);
            await handled;
        } finally {
            jest.useRealTimers();
        }
    });

    it('из конфигурации и протокольного дедлайна берётся минимум', async () => {
        jest.useFakeTimers({ doNotFake: ['nextTick'] });
        try {
            const adapter = new AckTestAdapter();
            adapter.ackEarly = { when: 'deadline', body: { early: true } };
            adapter.protocolDeadline = 200; // эффективный дедлайн — 200, не 1000
            setHandlerDelay(500);
            const bot = createBot(adapter, { webhookAckTimeout: 1000 });
            const res = createMockRes();
            const handled = bot.webhookHandle(createMockReq(ackUpdate(1)), res);
            // Целевой момент 200 - 50 = 150 мс: подтверждение ушло задолго до 1000.
            await jest.advanceTimersByTimeAsync(200);
            expect(res.ends).toHaveLength(1);
            expect(res.ends[0]).toBe(JSON.stringify({ early: true }));
            await jest.advanceTimersByTimeAsync(300);
            await handled;
        } finally {
            jest.useRealTimers();
        }
    });

    it('без ackEarly подтверждение не отправляется — прежнее поведение', async () => {
        const adapter = new AckTestAdapter();
        setHandlerDelay(50);
        const bot = createBot(adapter, { webhookAckTimeout: 100 });
        const res = createMockRes();
        await bot.webhookHandle(createMockReq(ackUpdate(1)), res);
        expect(res.ends).toHaveLength(1);
        expect(res.ends[0]).toBe('ok');
        expect(metricCalls.some((m) => m.name === EMetric.WEBHOOK_ACK_EARLY)).toBe(false);
    });

    it('повтор доставки подтверждается сохранённым дескриптором исходной операции', async () => {
        const adapter = new AckTestAdapter();
        adapter.ackEarly = { when: 'now', body: { early: 'saved' } };
        const bot = createBot(adapter);
        const res1 = createMockRes();
        await bot.webhookHandle(createMockReq(ackUpdate(1)), res1);
        expect(res1.ends[0]).toBe(JSON.stringify({ early: 'saved' }));
        expect(trace).toEqual(['start:1', 'end:1']);
        // Повтор той же доставки: подтверждение тем же протокольным ответом,
        // но handler заново не выполняется.
        trace.length = 0;
        const res2 = createMockRes();
        await bot.webhookHandle(createMockReq(ackUpdate(1)), res2);
        expect(res2.ends).toHaveLength(1);
        expect(res2.ends[0]).toBe(JSON.stringify({ early: 'saved' }));
        expect(trace).toEqual([]);
    });

    it('webhookAckTimeout больше предела таймера Node не срабатывает через 1 мс', async () => {
        jest.useFakeTimers({ doNotFake: ['nextTick'] });
        try {
            const adapter = new AckTestAdapter();
            adapter.ackEarly = { when: 'deadline', body: { early: true } };
            setHandlerDelay(50);
            const bot = createBot(adapter, { webhookAckTimeout: 3_000_000_000 });
            const res = createMockRes();
            const handled = bot.webhookHandle(createMockReq(ackUpdate(1)), res);
            await jest.advanceTimersByTimeAsync(10);
            expect(res.writableEnded).toBe(false);
            await jest.advanceTimersByTimeAsync(40);
            await handled;
            expect(res.ends).toEqual(['ok']);
        } finally {
            jest.useRealTimers();
        }
    });

    it('непригодный webhookAckTimeout: предупреждение, срок отключён; 0 и undefined — без предупреждения', async () => {
        const cases: Array<[unknown, boolean]> = [
            [Number.NaN, true],
            [-5, true],
            ['500', true],
            [0, false],
            [undefined, false],
        ];
        for (const [config, shouldWarn] of cases) {
            const adapter = new AckTestAdapter();
            adapter.ackEarly = { when: 'deadline', body: { early: true } };
            setHandlerDelay(10);
            const warnings: string[] = [];
            const bot = createTransportBot(adapter, AckTraceController);
            bot.setLogger({
                error: (): void => {},
                warn: (message: string): void => {
                    warnings.push(String(message));
                },
            });
            const res = createMockRes();
            try {
                Reflect.apply(bot.setAppConfig, bot, [{ webhookAckTimeout: config }]);
                await bot.webhookHandle(createMockReq(ackUpdate(1)), res);
                // Срок не задан: ответ после обработки, а не раннее подтверждение.
                expect(res.ends).toEqual(['ok']);
                expect(warnings.some((text) => text.includes('webhookAckTimeout'))).toBe(
                    shouldWarn,
                );
            } finally {
                await bot.close();
            }
        }
    });

    it('предупреждает один раз при настройке вебхука без раннего подтверждения', async () => {
        const adapter = new AlisaAdapter();
        const bot = new Bot().use(adapter);
        const warn = jest.fn();
        bot.setLogger({ warn, error: jest.fn() });

        try {
            bot.setAppConfig({ webhookAckTimeout: 0 });
            expect(warn).not.toHaveBeenCalled();
            Reflect.apply(bot.setAppConfig, bot, [{ webhookAckTimeout: '500' }]);
            expect(warn).toHaveBeenCalledTimes(1);
            expect(warn.mock.calls[0]?.[0]).toContain('webhookAckTimeout');
            bot.setAppConfig({ webhookAckTimeout: Number.POSITIVE_INFINITY });

            const res = createMockRes();
            const request = JSON.stringify(adapter.getQueryExample('помощь', 'test-user', 1, {}));
            await bot.webhookHandle(createMockReq(request), res);
            expect(res.statusCode).toBe(200);
            expect(warn).toHaveBeenCalledTimes(1);
        } finally {
            await bot.close();
        }
    });
});
