import { Navigation } from '../../src';

describe('Navigation tests', () => {
    let navigation: Navigation<number | { id: number; title: string }>;
    let elements: (number | { id: number; title: string })[] = [];

    beforeEach(() => {
        navigation = new Navigation();
        elements = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    });

    it('точное совпадение приоритетнее похожего и числовой ключ безопасен', () => {
        expect(new Navigation<string>().selectedElement(['привет', 'привт'], 'привт')).toBe(
            'привт',
        );
        const row = { title: 'Капучино', id: 1 };
        expect(navigation.selectedElement([row], 'Капучино', ['id', 'title'])).toBe(row);
        expect(navigation.selectedElement([row], 'Капучино', ['id'])).toBeNull();
    });

    it('после совпадения без учёта регистра проверяет точное написание и номер', () => {
        const nav = new Navigation<string>();
        expect(nav.selectedElement(['ДА', 'нет', 'да'], 'да')).toBe('да');
        expect(nav.selectedElement(['ДА', 'Да'], 'да')).toBe('ДА');
        expect(nav.selectedElement(['ВАРИАНТ 2', 'другой'], 'вариант 2')).toBe('другой');
    });

    it('выбирает самый похожий ответ даже после первого совпадения выше 90%', () => {
        const nav = new Navigation<string>();
        expect(nav.selectedElement(['abcdefghijXY', 'abcdefghijZ'], 'abcdefghij')).toBe(
            'abcdefghijZ',
        );
    });

    it('включает порог 75%, сохраняет первого при равенстве и пропускает слабых кандидатов', () => {
        const nav = new Navigation<string>();
        expect(nav.selectedElement(['очень длинная строка', 'zzzzz', 'abxd', 'axcd'], 'abcd')).toBe(
            'abxd',
        );
        expect(nav.selectedElement(['abyd', 'abcdx', 'abc'], 'abcd')).toBe('abcdx');
        expect(nav.selectedElement(['zabc', 'xyz'], 'abcx')).toBe('zabc');
        expect(nav.selectedElement(['абв', 'абг'], 'абд')).toBeNull();
    });

    it('не применяет границу LCS к оценке по окнам длинных строк', () => {
        const nav = new Navigation<string>();
        const query = 'а'.repeat(1200);
        const first = 'а'.repeat(100) + 'б' + 'а'.repeat(1099);
        expect(nav.selectedElement([first, query.toUpperCase()], query)).toBe(first);
        expect(nav.selectedElement([first, query], query)).toBe(query);
    });

    it.each([0, -1, NaN, 2.5, Infinity])('размер %p не ломает пагинацию', (size) => {
        const nav = new Navigation<number>(size);
        nav.elements = [1, 2, 3, 4, 5, 6];
        nav.thisPage = 99;
        expect(nav.getPageElements()).toEqual([6]);
        expect(nav.thisPage).toBe(1);
    });

    it('ищет только на текущей странице и допускает пустую запись среди объектов', () => {
        const nav = new Navigation<string | null | { title: string }>(2);
        const row = { title: 'дальше' };
        const items = ['один', 'два', null, row];
        expect(nav.selectedElement(items, 'дальше', 'title', 1)).toBe(row);
        expect(nav.selectedElement(items, 'один', 'title', 1)).toBeNull();
        expect(nav.selectedElement(['привет', 'мир'], 'привет', null, 0)).toBe('привет');
    });

    it('Get max page in navigation', () => {
        expect(navigation.maxVisibleElements).toEqual(5);
        expect(navigation.thisPage).toEqual(0);
        expect(navigation.getMaxPage(elements)).toEqual(2);
        elements.push(11);
        expect(navigation.getMaxPage(elements)).toEqual(3);
    });

    it('Get page info in navigation', () => {
        navigation.elements = elements;
        expect(navigation.getPageInfo()).toEqual('1 страница из 2');
        navigation.elements.push(11);
        expect(navigation.getPageInfo()).toEqual('1 страница из 3');
        navigation.thisPage = 1;
        expect(navigation.getPageInfo()).toEqual('2 страница из 3');
        navigation.thisPage = 2;
        expect(navigation.getPageInfo()).toEqual('3 страница из 3');
        navigation.thisPage = -12;
        expect(navigation.getPageInfo()).toEqual('1 страница из 3');
        navigation.thisPage = 12;
        expect(navigation.getPageInfo()).toEqual('1 страница из 3');
    });

    it('Get elements for navigation', () => {
        let tmpElements = navigation.getPageElements(elements, '');
        expect(tmpElements).toEqual([1, 2, 3, 4, 5]);

        tmpElements = navigation.getPageElements(elements, 'дальше');
        expect(navigation.thisPage).toEqual(1);
        expect(tmpElements).toEqual([6, 7, 8, 9, 10]);

        tmpElements = navigation.getPageElements(elements, 'дальше');
        expect(navigation.thisPage).toEqual(1);
        expect(tmpElements).toEqual([6, 7, 8, 9, 10]);

        tmpElements = navigation.getPageElements(elements, 'назад');
        expect(navigation.thisPage).toEqual(0);
        expect(tmpElements).toEqual([1, 2, 3, 4, 5]);

        tmpElements = navigation.getPageElements(elements, 'назад');
        expect(navigation.thisPage).toEqual(0);
        expect(tmpElements).toEqual([1, 2, 3, 4, 5]);
    });

    it('Selected number page', () => {
        navigation.elements = elements;
        expect(navigation.numberPage('1 страница')).toBe(true);
        expect(navigation.thisPage).toEqual(0);

        expect(navigation.numberPage('2 страница')).toBe(true);
        expect(navigation.thisPage).toEqual(1);

        expect(navigation.numberPage('3 страница')).toBe(true);
        expect(navigation.thisPage).toEqual(1);

        expect(navigation.numberPage('-2 страница')).toBe(true);
        expect(navigation.thisPage).toEqual(0);
    });

    it('Selected element', () => {
        navigation.elements = elements;
        let selectedElement = navigation.selectedElement(elements, `2`);
        expect(selectedElement).toEqual(2);
        elements = [];
        for (let i = 0; i < 10; i++) {
            elements.push({
                id: i + 1,
                title: `привет${i}`,
            });
        }
        (elements[3] as { id: number; title: string }).title = 'приветствую тебя мир';

        selectedElement = navigation.selectedElement(elements, '2');
        expect(selectedElement).toEqual({ id: 2, title: 'привет1' });

        selectedElement = navigation.selectedElement(elements, 'приветствую тебя мир', ['title']);
        expect(selectedElement).toEqual({ id: 4, title: 'приветствую тебя мир' });

        selectedElement = navigation.selectedElement(elements, 'привет', ['title'], 1);
        expect(selectedElement).toEqual({ id: 6, title: 'привет5' });

        selectedElement = navigation.selectedElement(elements, 'пока', ['title'], 1);
        expect(selectedElement).toEqual(null);
    });

    it('Page navigation arrow', () => {
        navigation.elements = elements;
        expect(navigation.getPageNav()).toEqual(['Дальше 👉']);
        navigation.thisPage = 1;
        expect(navigation.getPageNav()).toEqual(['👈 Назад']);
        navigation.maxVisibleElements = 2;
        expect(navigation.getPageNav()).toEqual(['👈 Назад', 'Дальше 👉']);
    });

    it('Page navigation number', () => {
        navigation.elements = elements;
        expect(navigation.getPageNav(true)).toEqual(['[1]', '2']);
        navigation.thisPage = 1;
        expect(navigation.getPageNav(true)).toEqual(['1', '[2]']);

        navigation.maxVisibleElements = 1;
        navigation.thisPage = 0;
        expect(navigation.getPageNav(true)).toEqual(['[1]', '2', '3', '4', '5', '... 10']);
        navigation.thisPage = 1;
        expect(navigation.getPageNav(true)).toEqual(['1', '[2]', '3', '4', '5', '... 10']);
        navigation.thisPage = 2;
        expect(navigation.getPageNav(true)).toEqual(['1', '2', '[3]', '4', '5', '... 10']);
        navigation.thisPage = 3;
        expect(navigation.getPageNav(true)).toEqual(['1', '2', '3', '[4]', '5', '6', '... 10']);
        navigation.thisPage = 4;
        expect(navigation.getPageNav(true)).toEqual(['1 ...', '3', '4', '[5]', '6', '7', '... 10']);
        navigation.thisPage = 5;
        expect(navigation.getPageNav(true)).toEqual(['1 ...', '4', '5', '[6]', '7', '8', '... 10']);
        navigation.thisPage = 6;
        expect(navigation.getPageNav(true)).toEqual(['1 ...', '5', '6', '[7]', '8', '9', '10']);
        navigation.thisPage = 7;
        expect(navigation.getPageNav(true)).toEqual(['1 ...', '6', '7', '[8]', '9', '10']);
        navigation.thisPage = 8;
        expect(navigation.getPageNav(true)).toEqual(['1 ...', '7', '8', '[9]', '10']);
        navigation.thisPage = 9;
        expect(navigation.getPageNav(true)).toEqual(['1 ...', '8', '9', '[10]']);
    });
});

describe('Navigation.selectedElement: число в конце текста', () => {
    it('берёт число только из конца текста', () => {
        const navigation = new Navigation<number>();
        const elements = [10, 20, 30];
        expect(navigation.selectedElement(elements, 'выбери 2')).toBe(20);
        expect(navigation.selectedElement(elements, '  3  ')).toBe(30);
        // Число не в конце — не номер элемента (уходит в поиск по схожести).
        expect(navigation.selectedElement(elements, 'закажи 2 литра')).toBeNull();
    });

    it('не зависает на длинной строке цифр с нецифровым хвостом', () => {
        const navigation = new Navigation<number>();
        const start = performance.now();
        navigation.selectedElement([1, 2, 3], `${'0'.repeat(20_000)}x`);
        expect(performance.now() - start).toBeLessThan(500);
    });
});

describe('Navigation: смена списка элементов', () => {
    it('getPageElements после сокращения списка возвращает доступную страницу', () => {
        const navigation = new Navigation<number>();
        const big = Array.from({ length: 12 }, (_, i) => i + 1);
        expect(navigation.getPageElements(big, 'дальше')).toEqual([6, 7, 8, 9, 10]);
        expect(navigation.getPageElements(null, 'дальше')).toEqual([11, 12]);
        expect(navigation.thisPage).toBe(2);

        expect(navigation.getPageElements([1, 2, 3])).toEqual([1, 2, 3]);
        expect(navigation.thisPage).toBe(0);
    });

    it('selectedElement после сокращения списка ищет на доступной странице', () => {
        const navigation = new Navigation<number>();
        const big = Array.from({ length: 12 }, (_, i) => i + 1);
        navigation.thisPage = 2;
        navigation.elements = big;
        expect(navigation.selectedElement([10, 20, 30], '2')).toBe(20);
        expect(navigation.thisPage).toBe(0);
    });

    it('selectedElement с явной страницей вне диапазона ограничивает страницу', () => {
        const navigation = new Navigation<number>();
        expect(navigation.selectedElement([1, 2, 3], '2', null, 9)).toBe(2);
        expect(navigation.thisPage).toBe(0);
    });
});
