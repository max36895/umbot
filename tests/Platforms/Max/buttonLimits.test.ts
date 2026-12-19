/**
 * Лимиты клавиатуры MAX по официальному контракту: до 30 рядов, 7 кнопок в ряду
 * (3 для link/open_app/geo/contact). Без buttons.row() каждая кнопка — отдельный ряд.
 */
import { AppContext, Buttons } from '../../../src';
import { MaxButton, type IMaxButton } from '../../../src/plugins';

interface ITestHarness {
    context: AppContext;
    buttons: Buttons;
    warns: string[];
}

function createHarness(): ITestHarness {
    const warns: string[] = [];
    const context = new AppContext();
    context.setLogger({ log: () => {}, error: () => {}, warn: (m) => warns.push(String(m)) });
    context.platformParams.utm_text = '';
    return { context, buttons: new Buttons(context), warns };
}

function rowsOf(keyboard: ReturnType<typeof MaxButton.buttonProcessing>): IMaxButton[][] {
    return keyboard.buttons as IMaxButton[][];
}

describe('MAX: лимиты клавиатуры', () => {
    it('35 сгруппированных кнопок (row() по 7) проходят все', () => {
        const { context, buttons, warns } = createHarness();
        for (let index = 0; index < 35; index += 1) {
            buttons.addBtn(`Кнопка ${index}`);
            if (index % 7 === 6) {
                buttons.row();
            }
        }

        const rows = rowsOf(buttons.getButtons((b) => MaxButton.buttonProcessing(b, context))!);

        expect(rows).toHaveLength(5);
        expect(rows.every((row) => row.length === 7)).toBe(true);
        expect(rows.flat()).toHaveLength(35);
        expect(warns).toEqual([]);
    });

    it('более 30 рядов отсекаются с предупреждением и числами', () => {
        const { context, buttons, warns } = createHarness();
        // 31 ряд по 7 кнопок = 217 кнопок: платформа примет 30 рядов = 210 кнопок.
        for (let row = 0; row < 31; row += 1) {
            for (let column = 0; column < 7; column += 1) {
                buttons.addBtn(`Кнопка ${row}-${column}`);
            }
            buttons.row();
        }

        const rows = rowsOf(buttons.getButtons((b) => MaxButton.buttonProcessing(b, context))!);

        expect(rows).toHaveLength(30);
        expect(rows.flat()).toHaveLength(210);
        expect(warns.join('\n')).toContain('при максимуме 30');
        expect(warns.join('\n')).toContain('217');
        expect(warns.join('\n')).toContain('отброшено рядов 1 (кнопок 7)');
    });

    it('31 ungrouped кнопка: предупреждение и прежняя раскладка по рядам', () => {
        const { context, buttons, warns } = createHarness();
        for (let index = 0; index < 31; index += 1) {
            buttons.addBtn(`Кнопка ${index}`);
        }

        const rows = rowsOf(buttons.getButtons((b) => MaxButton.buttonProcessing(b, context))!);

        expect(rows).toHaveLength(30);
        expect(rows.every((row) => row.length === 1)).toBe(true);
        expect(rows.flat()).toHaveLength(30);
        expect(warns.join('\n')).toContain('рядов 31');
        expect(warns.join('\n')).toContain('buttons.row()');
    });

    it('ряд с широкой кнопкой по-прежнему ограничен 3 кнопками', () => {
        const { context, buttons, warns } = createHarness();
        buttons
            .addBtn('1')
            .addBtn('2')
            .addBtn('3')
            .addBtn('4')
            .addLink('Сайт', 'https://example.com')
            .row();

        const rows = rowsOf(buttons.getButtons((b) => MaxButton.buttonProcessing(b, context))!);

        expect(rows.map((row) => row.length)).toEqual([3, 2]);
        expect(warns.some((warn) => warn.includes('В ряду 5 кнопок'))).toBe(true);
    });
});
