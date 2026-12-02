import { coarseTime } from '../../src/core/utils/coarseTime';

describe('coarseTime: грубые часы процесса', () => {
    afterEach(() => {
        jest.useRealTimers();
    });

    it('возвращает метку в шкале Date.now() с точностью интервала', () => {
        const before = Date.now();
        const value = coarseTime();
        const after = Date.now();
        // Часы отстают не больше интервала (10 мс) плюс запас на планировщик.
        expect(value).toBeGreaterThanOrEqual(before - 1000);
        expect(value).toBeLessThanOrEqual(after + 1);
    });

    it('не убывает при повторных вызовах', () => {
        const first = coarseTime();
        const second = coarseTime();
        expect(second).toBeGreaterThanOrEqual(first);
    });

    it('обновляется по интервалу и не читает Date.now() на каждый вызов', () => {
        jest.useFakeTimers();
        jest.setSystemTime(new Date('2030-01-01T00:00:00.000Z'));
        jest.isolateModules(() => {
            const fresh = (
                require('../../src/core/utils/coarseTime') as typeof import('../../src/core/utils/coarseTime')
            ).coarseTime;
            const first = fresh();
            expect(first).toBe(Date.UTC(2030, 0, 1));
            jest.setSystemTime(new Date('2030-01-01T00:00:05.000Z'));
            // До тика интервала отдаётся кэш, а не свежее время.
            expect(fresh()).toBe(first);
            jest.advanceTimersByTime(10);
            // После тика кэш равен текущему времени.
            expect(fresh()).toBe(Date.now());
            expect(fresh() - first).toBeGreaterThanOrEqual(5000);
        });
    });

    it('первый вызов после простоя не отдаёт метку загрузки модуля', () => {
        jest.useFakeTimers();
        jest.setSystemTime(new Date('2030-01-01T00:00:00.000Z'));
        jest.isolateModules(() => {
            const fresh = (
                require('../../src/core/utils/coarseTime') as typeof import('../../src/core/utils/coarseTime')
            ).coarseTime;
            // Модуль загружен, но вызовов не было (простой процесса/serverless):
            // таймер ещё не стартовал, метка должна быть актуальной.
            jest.setSystemTime(new Date('2030-01-01T00:01:00.000Z'));
            expect(fresh()).toBe(Date.now());
        });
    });
});
