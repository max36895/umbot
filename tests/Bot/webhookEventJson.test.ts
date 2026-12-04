/**
 * Контракт JSON-пути `webhookEvent`: тело строкой/Buffer/объектом, ошибки
 * разбора, circular-объект и ранний close во время принятой доставки.
 */
import { Bot, BotController } from '../../src';
import { TelegramAdapter } from '../../src/plugins';

class CountingController extends BotController {
    static calls = 0;

    action(): void {
        CountingController.calls++;
        this.text = 'ok';
        this.skipAutoReply = true;
    }
}

function update(id = 1): object {
    return {
        update_id: id,
        message: {
            message_id: id,
            from: { id: 42, first_name: 'U' },
            chat: { id: 42, type: 'private' },
            text: 'hello',
        },
    };
}

function createBot(controller: Parameters<Bot['initBotController']>[0] = CountingController): Bot {
    const bot = new Bot().use(new TelegramAdapter('test-token'));
    bot.setLogger({ error: () => {}, warn: () => {} });
    bot.setAppConfig({ isLocalStorage: true });
    bot.initBotController(controller);
    return bot;
}

beforeEach(() => {
    CountingController.calls = 0;
});

describe('webhookEvent: JSON-путь', () => {
    it('принимает строку, объект и Buffer одинаково', async () => {
        const bot = createBot();
        const first = await bot.webhookEvent(JSON.stringify(update(1)), {});
        const second = await bot.webhookEvent(update(2), {});
        const third = await bot.webhookEvent(Buffer.from(JSON.stringify(update(3))), {});
        await bot.close();

        expect([first.statusCode, second.statusCode, third.statusCode]).toEqual([200, 200, 200]);
        expect([first.body, second.body, third.body]).toEqual(['ok', 'ok', 'ok']);
        expect(CountingController.calls).toBe(3);
    });

    it('возвращает 400 для пустого, невалидного и скалярного JSON', async () => {
        const bot = createBot();
        const empty = await bot.webhookEvent(null, {});
        const invalid = await bot.webhookEvent('не json', {});
        const scalarNull = await bot.webhookEvent('null', {});
        const scalarZero = await bot.webhookEvent('0', {});
        await bot.close();

        expect(empty).toEqual({ statusCode: 400, body: 'Empty request' });
        expect(invalid).toEqual({ statusCode: 400, body: 'Invalid JSON' });
        expect(scalarNull).toEqual({ statusCode: 400, body: 'Empty request' });
        expect(scalarZero).toEqual({ statusCode: 400, body: 'Empty request' });
        expect(CountingController.calls).toBe(0);
    });

    it('circular-объект остаётся ошибкой 500 и не бросает синхронно', async () => {
        const bot = createBot();
        const circular: Record<string, unknown> = {};
        circular.self = circular;

        let promise: Promise<unknown> | undefined;
        expect(() => {
            promise = bot.webhookEvent(circular, {});
        }).not.toThrow();
        const result = await promise;
        await bot.close();

        expect(result).toEqual({ statusCode: 500, body: 'Internal Server Error' });
    });

    it('исключение при чтении заголовков становится ответом 500', async () => {
        const bot = createBot();
        const headers = new Proxy(
            {},
            {
                ownKeys(): never {
                    throw new Error('headers boom');
                },
            },
        );

        let promise: Promise<unknown> | undefined;
        expect(() => {
            promise = bot.webhookEvent(JSON.stringify(update()), headers);
        }).not.toThrow();
        const result = await promise;
        await bot.close();

        expect(result).toEqual({ statusCode: 500, body: 'Internal Server Error' });
    });

    it('повтор доставки подтверждается без второго action', async () => {
        const bot = createBot();
        const body = JSON.stringify(update(10));
        const first = await bot.webhookEvent(body, {});
        const retry = await bot.webhookEvent(body, {});
        await bot.close();

        expect([first.statusCode, retry.statusCode]).toEqual([200, 200]);
        expect(CountingController.calls).toBe(1);
    });

    it('close ждёт обработку, начатую до закрытия', async () => {
        let started!: () => void;
        const actionStarted = new Promise<void>((resolve) => {
            started = resolve;
        });
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        class SlowController extends BotController {
            async action(): Promise<void> {
                started();
                await gate;
                this.text = 'ok';
                this.skipAutoReply = true;
            }
        }
        const bot = createBot(SlowController);
        const event = bot.webhookEvent(JSON.stringify(update(20)), {});
        await actionStarted;
        let closed = false;
        const closing = bot.close().then(() => {
            closed = true;
        });
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(closed).toBe(false);
        release();
        await event;
        await closing;
        expect(closed).toBe(true);
    });

    it('close ждёт дедупликацию, начатую до закрытия', async () => {
        const bot = createBot();
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        bot.setCoordination({
            deliveryDedup: {
                accept: () => gate.then(() => null),
                acceptEvent: () => null,
                setDeliveryAck: () => {},
                finish: () => {},
            },
        });
        const event = bot.webhookEvent(JSON.stringify(update(30)), {});
        let closed = false;
        const closing = bot.close().then(() => {
            closed = true;
        });
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(closed).toBe(false);
        release();
        const result = await event;
        await closing;

        expect(result.statusCode).toBe(200);
        expect(closed).toBe(true);
    });
});
