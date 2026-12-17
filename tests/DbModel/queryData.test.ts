import { getQueryData } from '../../src';

describe('queryData', () => {
    it('разбирает числовые и строковые значения, игнорирует пустую строку', () => {
        expect(getQueryData('')).toBeNull();
        expect(getQueryData('`test`=512')).toEqual({ test: 512 });
        expect(getQueryData('`test`="test"')).toEqual({ test: 'test' });
        expect(getQueryData('`test1`=512 `test2`="test"')).toEqual({ test1: 512, test2: 'test' });
        expect(getQueryData('`test`=512 ')).toEqual({ test: 512 });
    });

    it('строго разбирает числа: дробные, отрицательные и экспонента', () => {
        expect(getQueryData('`a`=-12 `b`=7.5 `c`=1e3 `d`=-2.5e-1 `e`=0')).toEqual({
            a: -12,
            b: 7.5,
            c: 1000,
            d: -0.25,
            e: 0,
        });
    });

    it('нечисловые и неканонические записи оставляет строками', () => {
        expect(
            getQueryData('`a`=007 `b`=0x10 `c`=Infinity `d`=+1 `e`=1. `f`=1e `g`=NaN `h`=---'),
        ).toEqual({
            a: '007',
            b: '0x10',
            c: 'Infinity',
            d: '+1',
            e: '1.',
            f: '1e',
            g: 'NaN',
            h: '---',
        });
    });

    it('число в кавычках остаётся строкой', () => {
        expect(getQueryData('`a`="512"')).toEqual({ a: '512' });
    });

    it('поле без обратных кавычек не разбирается', () => {
        expect(getQueryData('test=512')).toEqual({});
    });
});
