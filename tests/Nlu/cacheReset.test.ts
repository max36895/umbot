/**
 * Тесты сброса кэша сущностей Nlu.
 *
 * Кэш создаётся при первом обращении; setNlu(clearCache) обязан корректно
 * работать и до создания кэша, и после — старые результаты не должны
 * возвращаться.
 */
import { Nlu } from '../../src';

describe('Nlu: сброс кэша сущностей', () => {
    it('setNlu с isClearCache сбрасывает кэш и без предварительных обращений', () => {
        const nlu = new Nlu();
        // Вызов не должен падать на ещё не созданном кэше.
        expect(() => nlu.setNlu({}, true)).not.toThrow();
        expect(nlu.getNluValue()).toEqual({});
    });

    it('setNlu(clearCache) действительно сбрасывает результаты по старым данным', () => {
        const nlu = new Nlu();
        nlu.setNlu({
            entities: [{ type: 'YANDEX.FIO', value: { first_name: 'Иван', last_name: 'Иванов' } }],
        });
        expect(nlu.getFio().status).toBe(true);
        // Новые данные + очистка кэша: старый результат не должен возвращаться.
        nlu.setNlu({ entities: [] }, true);
        expect(nlu.getFio().status).toBe(false);
    });

    it('поиск по пустым сущностям возвращает status=false', () => {
        const nlu = new Nlu();
        nlu.setNlu({ entities: [] });
        expect(nlu.getFio().status).toBe(false);
    });
});
