import {
    rateLimiter,
    destroyRateLimiter,
    RateLimitQueueOverflowError,
} from '../../src/middleware/rateLimiter';
import { BaseBotController } from '../../src';
import { T_TELEGRAM, TelegramAdapter } from '../../src/plugins';

describe('rateLimiter middleware', () => {
    let ctx: BaseBotController;
    let next: jest.Mock;

    beforeEach(() => {
        ctx = new BaseBotController();
        ctx.appContext.setLogger({ log: () => {}, error: () => {}, warn: () => {} });
        new TelegramAdapter().init(ctx.appContext);
        // Эмулируем ограничение в 2 запроса в минуту
        ctx.appContext.platforms[T_TELEGRAM]!.limit = 2;
        ctx.appType = T_TELEGRAM;
        ctx.userId = 'user123';
        next = jest.fn().mockResolvedValue(undefined);
        jest.useFakeTimers();
    });

    afterEach(() => {
        destroyRateLimiter();
        jest.useRealTimers();
    });

    it('явный лимит ограничивает платформу без limit адаптера', async () => {
        ctx.appType = 'alisa';
        ctx.appContext.platforms.alisa = { limit: undefined } as never;
        const middleware = rateLimiter(10, 60000, undefined, 1);
        await middleware(ctx, next);
        const queued = middleware(ctx, next);
        expect(next).toHaveBeenCalledTimes(1);
        jest.advanceTimersByTime(1000);
        await queued;
        expect(next).toHaveBeenCalledTimes(2);
    });

    it('явный лимит перекрывает limit адаптера и 0 его отключает', async () => {
        const middleware = rateLimiter(10, 60000, undefined, 1);
        await middleware(ctx, next);
        const queued = middleware(ctx, next);
        expect(next).toHaveBeenCalledTimes(1);
        jest.advanceTimersByTime(1000);
        await queued;
        expect(next).toHaveBeenCalledTimes(2);

        destroyRateLimiter();
        const disabled = rateLimiter(10, 60000, undefined, 0);
        await disabled(ctx, next);
        await disabled(ctx, next);
        await disabled(ctx, next);
        expect(next).toHaveBeenCalledTimes(5);
    });

    it('should allow requests under limit', async () => {
        const middleware = rateLimiter();
        const promise1 = middleware(ctx, next);
        const promise2 = middleware(ctx, next);

        await Promise.all([promise1, promise2]);

        expect(next).toHaveBeenCalledTimes(2);
    });

    it('should queue requests when limit exceeded', async () => {
        const middleware = rateLimiter(2);
        // Первые два пройдут сразу
        await middleware(ctx, next);
        await middleware(ctx, next);
        // Третий должен встать в очередь
        const third = middleware(ctx, next);
        // Убедимся, что next ещё не вызван
        expect(next).toHaveBeenCalledTimes(2);
        // Продвигаем время на 1 секунду, чтобы сбросился счётчик
        jest.advanceTimersByTime(1000);
        // Даём возможность очереди обработаться
        await third;
        expect(next).toHaveBeenCalledTimes(3);
    });

    it('should throw error when queue size exceeded', async () => {
        const middleware = rateLimiter(2); // макс очередь 2
        // Заполняем лимит (2 запроса)
        await middleware(ctx, next);
        await middleware(ctx, next);
        // Добавляем 3 в очередь (2 поместятся)
        const p1 = middleware(ctx, next);
        const p2 = middleware(ctx, next);
        // Третий должен выбросить ошибку
        const p3 = middleware(ctx, next);

        await expect(p3).rejects.toBeInstanceOf(RateLimitQueueOverflowError);
        await expect(p3).rejects.toThrow('rateLimit - Превышено ограничение на размер очереди');
        // Флаг позволяет вызывающему коду отличить отказ из-за перегрузки
        expect(ctx.platformOptions.rateLimitOverflow).toBe(true);
        // Проверяем, что p1 и p2 выполнятся после таймера
        jest.advanceTimersByTime(1000);
        await Promise.all([p1, p2]);
        expect(next).toHaveBeenCalledTimes(4); // два первых + два из очереди
    });

    it('батч из очереди не превышает лимит за счёт свежих запросов того же окна', async () => {
        const middleware = rateLimiter(10);
        // Окно 1: исчерпываем лимит (2 запроса)
        await middleware(ctx, next);
        await middleware(ctx, next);
        // Две задачи встают в очередь
        const p1 = middleware(ctx, next);
        const p2 = middleware(ctx, next);
        // Окно 2: пачка из очереди исполняется, счётчик сбрасывается в 0
        jest.advanceTimersByTime(1000);
        await Promise.all([p1, p2]);
        expect(next).toHaveBeenCalledTimes(4);
        // Всё ещё окно 2: счётчик исчерпан пачкой, поэтому свежий запрос не
        // проходит мгновенно, а встаёт в очередь. Раньше он проходил сразу,
        // и реальный rps за окно доходил до 2x лимита.
        const fresh = middleware(ctx, next);
        expect(next).toHaveBeenCalledTimes(4);
        // Окно 3: задача из очереди исполняется
        jest.advanceTimersByTime(1000);
        await fresh;
        expect(next).toHaveBeenCalledTimes(5);
    });

    it('should handle multiple users separately', async () => {
        const middleware = rateLimiter();
        const ctx2 = new BaseBotController();
        ctx2.setAppContext(ctx.appContext);
        ctx2.appType = T_TELEGRAM;
        ctx2.userId = 'user456';

        // Для первого юзера превышаем лимит
        await middleware(ctx, next); // 1
        await middleware(ctx, next); // 2
        const third = middleware(ctx, next); // в очередь

        // Для второго юзера должно работать независимо
        await middleware(ctx2, next); // 1
        await middleware(ctx2, next); // 2
        expect(next).toHaveBeenCalledTimes(4); // первые два от каждого юзера

        jest.advanceTimersByTime(1000);
        await third;
        expect(next).toHaveBeenCalledTimes(5);
    });

    it('getKey: общий ключ ограничивает платформу целиком, смена userId лимит не обходит', async () => {
        const middleware = rateLimiter(100, 60000, (c) => c.appType ?? '');
        const other = new BaseBotController();
        other.setAppContext(ctx.appContext);
        other.appType = T_TELEGRAM;
        other.userId = 'attacker-rotated-id';

        await middleware(ctx, next); // 1
        await middleware(other, next); // 2 — тот же ключ платформы
        const queued = middleware(other, next); // лимит 2 исчерпан — в очередь

        expect(next).toHaveBeenCalledTimes(2);
        jest.advanceTimersByTime(1000);
        await queued;
        expect(next).toHaveBeenCalledTimes(3);
    });

    it('при переполнении вытесняется давно неактивный пользователь, а недавно активный сохраняет счётчик', async () => {
        const middleware = rateLimiter(10, 60 * 60 * 1000);
        const asUser = (userId: string): BaseBotController => {
            const user = new BaseBotController(ctx.appContext);
            user.appType = T_TELEGRAM;
            user.userId = userId;
            return user;
        };
        // «old» исчерпал лимит (2) первым, «fresh» — последним перед переполнением.
        await middleware(asUser('old'), next);
        await middleware(asUser('old'), next);
        for (let i = 0; i < 9_998; i++) {
            await middleware(asUser(`u${i}`), next);
        }
        await middleware(asUser('fresh'), next);
        await middleware(asUser('fresh'), next);
        // Новый пользователь сверх 10 000 записей вытесняет самую давнюю — «old».
        await middleware(asUser('newcomer'), next);
        const calls = next.mock.calls.length;

        // «old» вытеснен: счётчик новый, запрос проходит сразу.
        await middleware(asUser('old'), next);
        expect(next).toHaveBeenCalledTimes(calls + 1);
        // «fresh» не вытеснен: лимит исчерпан, запрос встаёт в очередь.
        const queued = middleware(asUser('fresh'), next);
        expect(next).toHaveBeenCalledTimes(calls + 1);
        jest.advanceTimersByTime(1000);
        await queued;
        expect(next).toHaveBeenCalledTimes(calls + 2);
    });

    it('очистка по таймеру удаляет только записи без активности дольше inactivityTimeout', async () => {
        const middleware = rateLimiter(10, 2000);
        await middleware(ctx, next);
        await middleware(ctx, next);
        // Запись ещё жива: третий запрос в том же окне встаёт в очередь.
        jest.advanceTimersByTime(500);
        const queued = middleware(ctx, next);
        jest.advanceTimersByTime(1000);
        await queued;
        expect(next).toHaveBeenCalledTimes(3);
        // Неактивность дольше 2 с: запись удалена, новый счётчик пропускает сразу два запроса.
        jest.advanceTimersByTime(5000);
        await middleware(ctx, next);
        await middleware(ctx, next);
        expect(next).toHaveBeenCalledTimes(5);
    });

    it('destroyRateLimiter во время локальной пачки отклоняет остаток как destroyed', async () => {
        let release!: () => void;
        let markStarted!: () => void;
        const started = new Promise<void>((resolve) => {
            markStarted = resolve;
        });
        const middleware = rateLimiter(10);
        await middleware(ctx, next);
        await middleware(ctx, next);
        next.mockImplementationOnce(async () => {
            markStarted();
            await new Promise<void>((resolve) => {
                release = resolve;
            });
        });
        const p1 = middleware(ctx, next);
        const p2 = middleware(ctx, next);
        jest.advanceTimersByTime(1000);
        await started;

        destroyRateLimiter();
        release();

        await expect(p1).resolves.toBeUndefined();
        await expect(p2).rejects.toThrow('Rate limiter destroyed');
    });

    it('destroyRateLimiter очищает все инстансы, а не только последний', async () => {
        ctx.appContext.platforms[T_TELEGRAM]!.limit = 1;
        const limiter1 = rateLimiter(10);
        const limiter2 = rateLimiter(10);

        // Первый запрос каждого инстанса проходит, вторые встают в очередь
        await limiter1(ctx, next);
        const queued1 = limiter1(ctx, next);
        await limiter2(ctx, next);
        const queued2 = limiter2(ctx, next);

        // Очереди не обработаны (таймеры не продвигали) — сработали только первые два
        expect(next).toHaveBeenCalledTimes(2);

        destroyRateLimiter();

        // Оба ожидающих запроса из разных инстансов должны быть отклонены
        await expect(queued1).rejects.toThrow('Rate limiter destroyed');
        await expect(queued2).rejects.toThrow('Rate limiter destroyed');
    });

    it('ожидание между задачами пачки проходит и не теряет оставшиеся запросы', async () => {
        ctx.appContext.platforms[T_TELEGRAM]!.limit = 1;
        const middleware = rateLimiter(10);
        await middleware(ctx, next);
        const p1 = middleware(ctx, next);
        const p2 = middleware(ctx, next);
        expect(next).toHaveBeenCalledTimes(1);

        await jest.advanceTimersByTimeAsync(1000);
        expect(next).toHaveBeenCalledTimes(2);
        await jest.advanceTimersByTimeAsync(999);
        expect(next).toHaveBeenCalledTimes(2);
        await jest.advanceTimersByTimeAsync(1);
        await Promise.all([p1, p2]);
        expect(next).toHaveBeenCalledTimes(3);
    });

    it('валидирует параметры при создании middleware', () => {
        expect(() => rateLimiter(NaN)).toThrow(RangeError);
        expect(() => rateLimiter(-1)).toThrow(RangeError);
        expect(() => rateLimiter(1.5)).toThrow(RangeError);
        expect(() => rateLimiter(Infinity)).toThrow(RangeError);
        expect(() => rateLimiter(10, 0)).toThrow(RangeError);
        expect(() => rateLimiter(10, -1)).toThrow(RangeError);
        expect(() => rateLimiter(10, NaN)).toThrow(RangeError);
        expect(() => rateLimiter(10, 60000, undefined, NaN)).toThrow(RangeError);
        expect(() => rateLimiter(10, 60000, undefined, 1.5)).toThrow(RangeError);
        expect(() => rateLimiter(10, 60000, undefined, -1.5)).toThrow(RangeError);
        expect(() => rateLimiter(10, 60000, 'not-fn' as never)).toThrow(TypeError);
        expect(() => rateLimiter(10, Infinity)).not.toThrow();
    });

    it('maxQueueSize = 0 отклоняет запрос сверх лимита без очереди', async () => {
        const middleware = rateLimiter(0);
        await middleware(ctx, next);
        await middleware(ctx, next);
        await expect(middleware(ctx, next)).rejects.toBeInstanceOf(RateLimitQueueOverflowError);
    });

    it('дробный limit адаптера не вешает очередь: 0.5 округляется до 1', async () => {
        ctx.appContext.platforms[T_TELEGRAM]!.limit = 0.5;
        const middleware = rateLimiter(10);
        await middleware(ctx, next);
        const queued = middleware(ctx, next);
        expect(next).toHaveBeenCalledTimes(1);
        jest.advanceTimersByTime(1000);
        await queued;
        expect(next).toHaveBeenCalledTimes(2);
    });

    it('свежий запрос на границе окна не даёт очереди второй лимит', async () => {
        const middleware = rateLimiter(10);
        await middleware(ctx, next); // окно 1: 1
        await middleware(ctx, next); // окно 1: 2 — лимит
        const p1 = middleware(ctx, next);
        const p2 = middleware(ctx, next);
        expect(next).toHaveBeenCalledTimes(2);

        jest.advanceTimersByTime(1000);
        // Свежий запрос в новом окне сбрасывает счётчик и занимает первый слот.
        const fresh = middleware(ctx, next);
        expect(next).toHaveBeenCalledTimes(3);
        await jest.advanceTimersByTimeAsync(0);
        // Пачка берёт только оставшийся слот окна: выполняется p1, p2 ждёт.
        expect(next).toHaveBeenCalledTimes(4);
        await jest.advanceTimersByTimeAsync(1000);
        await Promise.all([p1, p2, fresh]);
        expect(next).toHaveBeenCalledTimes(5);
    });

    it('таймер ожидания очереди удерживает процесс и снимается при destroyRateLimiter', async () => {
        jest.useRealTimers();
        const user = new BaseBotController(ctx.appContext);
        user.appType = T_TELEGRAM;
        user.userId = 'ref-wait-user';
        const middleware = rateLimiter(10);
        const first = middleware(user, next);
        const second = middleware(user, next);
        const setTimeoutSpy = jest.spyOn(global, 'setTimeout');
        const clearTimeoutSpy = jest.spyOn(global, 'clearTimeout');
        const queued = middleware(user, next);
        const waitTimer = setTimeoutSpy.mock.results
            .map((result) => result.value as ReturnType<typeof setTimeout> | undefined)
            .find((value) => value !== undefined && typeof value.hasRef === 'function');

        expect(waitTimer).toBeDefined();
        expect(waitTimer!.hasRef()).toBe(true);

        destroyRateLimiter();
        await expect(queued).rejects.toThrow('Rate limiter destroyed');
        expect(clearTimeoutSpy).toHaveBeenCalledWith(waitTimer);
        await Promise.all([first, second]);
        setTimeoutSpy.mockRestore();
        clearTimeoutSpy.mockRestore();
    });
});
