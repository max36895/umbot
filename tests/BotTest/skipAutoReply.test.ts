import { PassThrough } from 'node:stream';
import { BotController } from '../../src';
import { BotTest } from '../../src/core/BotTest';
import {
    AlisaAdapter,
    T_ALISA,
    T_TELEGRAM,
    TelegramAdapter,
    TelegramRequest,
} from '../../src/plugins';

class TestController extends BotController {
    action(): void {
        this.text = `[${this.originalUserCommand}]`;
    }
}

describe('BotTest: консольный сеанс', () => {
    const stdin = Object.getOwnPropertyDescriptor(process, 'stdin')!;
    let input: PassThrough;
    let bot: BotTest | undefined;

    beforeEach(() => {
        bot = undefined;
        input = new PassThrough();
        Object.defineProperty(process, 'stdin', { get: () => input });
    });

    afterEach(async () => {
        Object.defineProperty(process, 'stdin', stdin);
        input.destroy();
        jest.restoreAllMocks();
        await bot?.close();
    });

    it('освобождает сеанс при ошибке чтения стандартного ввода', async () => {
        jest.spyOn(console, 'log').mockImplementation(() => {});
        bot = new BotTest(T_ALISA, TestController).use(new AlisaAdapter());
        bot.setLogger({ log: jest.fn(), warn: jest.fn(), error: jest.fn() });
        const readerStarted = new Promise<void>((resolve) => input.once('resume', resolve));
        const completion = expect(bot.test()).rejects.toThrow('Ошибка потока ввода');

        await readerStarted;
        input.destroy(new Error('Ошибка потока ввода'));
        await completion;
        expect(input.listenerCount('data')).toBe(0);
        expect(input.listenerCount('error')).toBe(0);
    });

    it.each([
        ['EOF', 'первая\r\n\r\nвторая', ['[первая]', '[]', '[вторая]']],
        ['exit', 'первая\nexit\nлишняя\n', ['[первая]']],
    ] as const)('обрабатывает строки по порядку до %s', async (end, data, replies) => {
        const log = jest.spyOn(console, 'log').mockImplementation(() => {});
        bot = new BotTest(T_ALISA, TestController).use(new AlisaAdapter());
        bot.setPlatformParams({ intents: [] });
        bot.setLogger({ log: jest.fn(), warn: jest.fn(), error: jest.fn() });
        if (end === 'EOF') {
            input.end(data);
        } else {
            input.write(data);
        }

        await bot.test();

        const answers = log.mock.calls
            .map(([line]) => String(line))
            .filter((line) => line.startsWith('\nОтвет: > '));
        expect(answers.slice(1)).toEqual(replies.map((reply) => `\nОтвет: > ${reply}`));
        expect(input.listenerCount('data')).toBe(0);
        expect(input.listenerCount('error')).toBe(0);
    });

    it('держит skipAutoReply включённым на всех ходах диалога', async () => {
        // clearStoreData() в конце каждой итерации сбрасывает skipAutoReply в false,
        // поэтому со второго ввода адаптер уходил в реальный Telegram API прямо
        // из локального теста. Флаг должен переустанавливаться на каждом ходе.
        const call = jest.spyOn(TelegramRequest.prototype, 'call').mockResolvedValue(null);

        // Фиксируем состояние флага на момент формирования ответа каждого хода.
        const flagPerTurn: boolean[] = [];
        const originalGetContent = TelegramAdapter.prototype.getContent;
        jest.spyOn(TelegramAdapter.prototype, 'getContent').mockImplementation(function (
            this: TelegramAdapter,
            controller,
        ) {
            flagPerTurn.push(controller.skipAutoReply);
            return originalGetContent.call(this, controller);
        });

        input.end('второй запрос\nтретий запрос\nexit\n');
        jest.spyOn(console, 'log').mockImplementation(() => {});

        bot = new BotTest(T_TELEGRAM);
        bot.setLogger({ log: () => {}, error: () => {}, warn: () => {} });
        bot.initBotController(TestController);
        bot.use(new TelegramAdapter('test-token'));

        await bot.test({ isShowTime: false });

        expect(call).not.toHaveBeenCalled();
        expect(flagPerTurn).toEqual([true, true, true]);
    });
});
