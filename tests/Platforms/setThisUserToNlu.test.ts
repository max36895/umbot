/**
 * Тесты setThisUserToNlu — фильтра пустых данных отправителя у чат-платформ.
 *
 * Хелпер не должен записывать в NLU пустые поля (зеркально hasAnyNluKey для
 * голосовых платформ): иначе поиск по имени пользователя получает мусор.
 */
import { BotController } from '../../src';
import { setThisUserToNlu } from '../../src/plugins/platforms/Base/utils';

class TestController extends BotController {
    action(): void {
        // не используется: тест работает напрямую с NLU-компонентом
    }
}

describe('setThisUserToNlu', () => {
    let controller: TestController;

    beforeEach(() => {
        controller = new TestController();
    });

    it('записывает данные в буфер и создаёт Nlu только при первом обращении', () => {
        setThisUserToNlu(controller, {
            username: 'ivan',
            first_name: null,
            last_name: null,
        });
        // Хелпер не должен создавать Nlu: это память на каждый запрос.
        expect(controller.isNluInit()).toBe(false);

        expect(controller.nlu.getUserName()).toEqual({
            username: 'ivan',
            first_name: null,
            last_name: null,
        });
        expect(controller.isNluInit()).toBe(true);
    });

    it('setThisUser после создания Nlu пишет напрямую в него', () => {
        setThisUserToNlu(controller, { username: 'a', first_name: null, last_name: null });
        expect(controller.nlu.getUserName()?.username).toBe('a');

        setThisUserToNlu(controller, { username: null, first_name: 'Иван', last_name: null });
        const user = controller.nlu.getUserName();
        expect(user?.username).toBeNull();
        expect(user?.first_name).toBe('Иван');
    });

    it('не записывает пустые поля', () => {
        setThisUserToNlu(controller, {
            username: null,
            first_name: null,
            last_name: null,
        });

        expect(controller.nlu.getUserName()).toBeNull();
    });

    it('не записывает ничего, если полей нет вовсе', () => {
        setThisUserToNlu(controller, {});

        expect(controller.nlu.getUserName()).toBeNull();
    });

    it('пустая строка считается отсутствием данных (как в адаптерах: || null)', () => {
        // Адаптеры приводят falsy к null до вызова, но хелпер обязан
        // интерпретировать пустые строки так же безопасно.
        setThisUserToNlu(controller, { username: '', first_name: '', last_name: '' });

        expect(controller.nlu.getUserName()).toBeNull();
    });

    it('clearStoreData сбрасывает буфер несозданного Nlu', () => {
        setThisUserToNlu(controller, { username: 'ivan', first_name: null, last_name: null });
        expect(controller.isNluInit()).toBe(false);

        controller.clearStoreData();

        // После сброса буфер не должен доехать до нового Nlu.
        expect(controller.nlu.getUserName()).toBeNull();
    });

    it('clearStoreData сбрасывает записанные данные', () => {
        setThisUserToNlu(controller, { username: 'ivan', first_name: null, last_name: null });
        expect(controller.nlu.getUserName()?.username).toBe('ivan');

        controller.clearStoreData();

        expect(controller.nlu.getUserName()).toBeNull();
    });

    it('несколько записей: остаётся последняя', () => {
        setThisUserToNlu(controller, { username: 'first', first_name: null, last_name: null });
        setThisUserToNlu(controller, { username: 'second', first_name: null, last_name: null });

        expect(controller.nlu.getUserName()?.username).toBe('second');
    });
});
