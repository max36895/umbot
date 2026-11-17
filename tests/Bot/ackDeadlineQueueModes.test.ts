/**
 * A4: getAckDeadline — отдельное понятие и не должно включать голосовую ветку
 * очередей (UserQueues: наличие getResponseTimeout bypass-ит serial/drop/latest
 * и ограничивает ожидание половиной оставшегося срока). Адаптер с ack-дедлайном,
 * но без getResponseTimeout, обрабатывается в выбранном режиме конкурентности
 * как обычная чат-платформа.
 */
import { Bot } from '../../src';
import {
    AckTestAdapter,
    AckTraceController,
    ackUpdate,
    createTransportBot,
    resetTrace,
    setHandlerDelay,
    trace,
} from '../helpers/transportAdapters';

describe('A4: ack-дедлайн не влияет на режимы очереди разговоров', () => {
    beforeEach(() => {
        resetTrace();
        jest.restoreAllMocks();
    });

    function createBot(adapter: AckTestAdapter, config?: Record<string, unknown>): Bot {
        return createTransportBot(adapter, AckTraceController, config);
    }

    it("режим 'serial' сохраняется у адаптера с getAckDeadline (без getResponseTimeout)", async () => {
        const adapter = new AckTestAdapter();
        adapter.protocolDeadline = 3000; // HTTP-дедлайн задан независимо от срока ответа логики.
        setHandlerDelay(50);
        const bot = createBot(adapter, {
            turnConcurrency: { mode: 'serial', maxQueue: 8 },
        });
        // Два запроса ОДНОГО пользователя: serial-очередь выполняет их по очереди.
        await Promise.all([bot.webhookEvent(ackUpdate(1), {}), bot.webhookEvent(ackUpdate(2), {})]);
        // При bypass голосовой ветки (режим 'wait' + параллель) порядок был бы
        // произвольным; serial гарантирует строгую последовательность.
        expect(trace).toEqual(['start:1', 'end:1', 'start:2', 'end:2']);
    });

    it("режим 'drop' сохраняется: второй запрос того же разговора не обрабатывается", async () => {
        const adapter = new AckTestAdapter();
        adapter.protocolDeadline = 3000;
        setHandlerDelay(100);
        const bot = createBot(adapter, {
            turnConcurrency: { mode: 'drop' },
        });
        // Разные update_id: одинаковые тела перехватил бы дедуп до очереди разговоров
        const [first, second] = await Promise.all([
            bot.webhookEvent(ackUpdate(1), {}),
            bot.webhookEvent(ackUpdate(2), {}),
        ]);
        expect(first.statusCode).toBe(200);
        // Drop: платформа получает пустое подтверждение, handler не выполняется.
        expect(second.statusCode).toBe(200);
        expect(trace).toEqual(['start:1', 'end:1']);
    });

    it("режим 'latest' сохраняется: выполняется только самый свежий запрос", async () => {
        const adapter = new AckTestAdapter();
        adapter.protocolDeadline = 3000;
        setHandlerDelay(80);
        const bot = createBot(adapter, {
            turnConcurrency: { mode: 'latest' },
        });
        const results = await Promise.all([
            bot.webhookEvent(ackUpdate(1), {}),
            bot.webhookEvent(ackUpdate(2), {}),
            bot.webhookEvent(ackUpdate(3), {}),
        ]);
        // Все три запроса получают подтверждение; отменённые возвращают пустой
        // ответ без выполнения логики.
        for (const result of results) {
            expect(result.statusCode).toBe(200);
        }
        expect(trace).toContain('start:3');
        // 'latest' отменяет только ожидающие запросы: первый стартовал сразу
        // (очередь была свободна) и завершается, второй (отменённый) — нет.
        expect(trace).toContain('end:1');
        expect(trace.filter((item) => item === 'end:2')).toHaveLength(0);
    });
});
