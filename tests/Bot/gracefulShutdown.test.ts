/**
 * Graceful shutdown (SIGTERM/SIGINT): после чистого завершения процесс должен
 * выходить сам (event loop освобождён), а принудительный `process.exit` —
 * только страховка на случай, если цикл продолжают держать чужие дескрипторы.
 */
import { once } from 'node:events';
import * as http from 'node:http';
import { Bot } from '../../src';
import { ShutdownSignals } from '../../src/core/utils/ShutdownSignals';

const mockExit = (): jest.SpyInstance =>
    jest
        .spyOn(process, 'exit')
        .mockImplementation((() => undefined) as (code?: string | number | null) => never);

describe('Bot: graceful shutdown', () => {
    let bot: Bot;
    let exitSpy: jest.SpyInstance;

    beforeEach(() => {
        bot = new Bot();
        bot.setLogger({ log: () => {}, error: () => {}, warn: () => {} });
        exitSpy = mockExit();
    });

    afterEach(async () => {
        // close() снимает и подписки на сигналы, и страховочный таймер выхода.
        await bot.close();
        exitSpy.mockRestore();
    });

    it('ошибка очистки доставляется до закрытия диагностики', async () => {
        bot.setAppConfig({ diagnostics: { enabled: true } });
        const seen: string[] = [];
        bot.onError(({ event }) => {
            seen.push(event.name);
        });
        jest.spyOn(bot.getAppContext().command, 'clearCommands').mockImplementation(() => {
            throw new Error('cleanup');
        });
        const server = bot.start('127.0.0.1', 0);
        await once(server, 'listening');
        process.emit('SIGTERM');
        await bot.close();
        expect(seen).toContain('shutdown.error');
    });

    it('не завершает процесс принудительно после чистого shutdown', async () => {
        const server = bot.start('127.0.0.1', 0);
        await once(server, 'listening');

        process.emit('SIGTERM');

        // Ждём завершения shutdown: сервер перестал слушать порт.
        for (let i = 0; i < 200 && server.listening; i++) {
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(server.listening).toBe(false);
        // Страховка настроена на секунды: сразу после завершения принудительного
        // выхода быть не должно — при чистом цикле процесс выйдет сам.
        await new Promise((resolve) => setTimeout(resolve, 600));
        expect(exitSpy).not.toHaveBeenCalled();
    }, 15000);

    it('close() закрывает idle keep-alive соединения, не ожидая keepAliveTimeout', async () => {
        const server = bot.start('127.0.0.1', 0);
        await once(server, 'listening');
        const address = server.address();
        if (!address || typeof address === 'string') {
            throw new Error('Не удалось получить порт сервера');
        }

        const agent = new http.Agent({ keepAlive: true });
        try {
            const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
                http.get(
                    { host: '127.0.0.1', port: address.port, path: '/health', agent },
                    resolve,
                ).on('error', reject);
            });
            response.resume();
            await once(response, 'end');

            const started = Date.now();
            await bot.close();
            // Порог отделяет исправленное поведение от ожидания keepAliveTimeout (5 с).
            expect(Date.now() - started).toBeLessThan(3000);
        } finally {
            agent.destroy();
        }
    }, 15000);

    it.each([
        [1000, 1000, false],
        [2_147_483_648, 10_000, true],
    ])(
        'сохраняет страховку во время destroy (%i мс → %i мс, с начатым close: %s)',
        async (timeout, expected, closeStarted) => {
            let release!: () => void;
            const hung = new Promise<void>((resolve) => {
                release = resolve;
            });
            let notifyDestroy!: () => void;
            const destroying = new Promise<void>((resolve) => {
                notifyDestroy = resolve;
            });
            bot.setAppConfig({ shutdownTimeoutMs: timeout });
            bot.use({
                init: () => {},
                destroy: () => {
                    notifyDestroy();
                    return hung;
                },
            });
            await once(bot.start('127.0.0.1', 0), 'listening');

            jest.useFakeTimers({ doNotFake: ['nextTick'] });
            try {
                const manualClose = closeStarted ? bot.close() : null;
                process.emit('SIGTERM');
                await destroying;
                const closing = bot.close();
                if (manualClose) {
                    expect(closing).toBe(manualClose);
                }
                jest.advanceTimersByTime(expected - 1);
                expect(exitSpy).not.toHaveBeenCalled();
                jest.advanceTimersByTime(1);
                // Остановка не успела завершиться — принудительный выход с кодом 1.
                expect(exitSpy).toHaveBeenCalledWith(1);
                release();
                await closing;
            } finally {
                release();
                await bot.close();
                jest.useRealTimers();
            }
        },
    );
});

describe('ShutdownSignals: страховка принудительного выхода', () => {
    beforeEach(() => {
        jest.useFakeTimers();
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    it('снятие подписок сохраняет таймер, явная отмена снимает страховку', () => {
        const exitSpy = mockExit();
        const signals = new ShutdownSignals(() => {});

        signals.armForceExit(5000);
        signals.remove();
        jest.advanceTimersByTime(4999);
        expect(exitSpy).not.toHaveBeenCalled();
        jest.advanceTimersByTime(1);
        // По умолчанию страховка — для незавершённой остановки, поэтому код 1.
        expect(exitSpy).toHaveBeenCalledWith(1);

        exitSpy.mockClear();
        signals.armForceExit(5000);
        signals.cancelForceExit();
        jest.advanceTimersByTime(5000);
        expect(exitSpy).not.toHaveBeenCalled();

        exitSpy.mockRestore();
    });
});
