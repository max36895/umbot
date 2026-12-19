/**
 * Лимиты клавиатуры Viber: 6 колонок, до 24 рядов keyboard; карточка (rich_media) — до 7 рядов.
 */
import { AppContext, Buttons } from '../../../src';
import { ViberButton, type IViberButton } from '../../../src/plugins';
import { buttonProcessing } from '../../../src/plugins/platforms/Viber/Button';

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

/**
 * Группирует плоский список кнопок Viber в ряды по Columns (по умолчанию 6).
 */
function groupColumns(buttons: readonly IViberButton[]): number[] {
    const sums: number[] = [];
    let used = 0;
    for (const button of buttons) {
        const columns = button.Columns ?? 6;
        if (used > 0 && used + columns > 6) {
            sums.push(used);
            used = 0;
        }
        used += columns;
        if (used >= 6) {
            sums.push(used);
            used = 0;
        }
    }
    if (used > 0) {
        sums.push(used);
    }
    return sums;
}

describe('Viber: лимиты клавиатуры', () => {
    it('12 сгруппированных кнопок доходят: два ряда по 6 колонок', () => {
        const { context, buttons, warns } = createHarness();
        for (let index = 0; index < 12; index += 1) {
            buttons.addBtn(`Кнопка ${index}`);
        }
        buttons.row();

        const keyboard = buttons.getButtons((b) => ViberButton.buttonProcessing(b, context));

        expect(keyboard?.Buttons).toHaveLength(12);
        expect(groupColumns(keyboard!.Buttons)).toEqual([6, 6]);
        // Ряд из 12 кнопок разбит на строки по 6 с предупреждением layoutButtonRows,
        // а предупреждения о превышении лимита рядов быть не должно.
        expect(warns.filter((warn) => warn.includes('превышает лимит'))).toEqual([]);
    });

    it('42 сгруппированные кнопки доходят: семь рядов по 6 колонок', () => {
        const { context, buttons, warns } = createHarness();
        for (let index = 0; index < 42; index += 1) {
            buttons.addBtn(`Кнопка ${index}`);
        }
        buttons.row();

        const keyboard = buttons.getButtons((b) => ViberButton.buttonProcessing(b, context));

        expect(keyboard?.Buttons).toHaveLength(42);
        expect(groupColumns(keyboard!.Buttons)).toEqual([6, 6, 6, 6, 6, 6, 6]);
        expect(warns.filter((warn) => warn.includes('превышает лимит'))).toEqual([]);
    });

    it('более 24 рядов отсекаются с предупреждением и числами', () => {
        const { context, buttons, warns } = createHarness();
        for (let index = 0; index < 26; index += 1) {
            buttons.addBtn(`Кнопка ${index}`);
        }

        const keyboard = buttons.getButtons((b) => ViberButton.buttonProcessing(b, context));

        expect(keyboard?.Buttons).toHaveLength(24);
        expect(warns.join('\n')).toContain('при максимуме 24');
        expect(warns.join('\n')).toContain('рядов 26');
        expect(warns.join('\n')).toContain('отброшено рядов 2 (кнопок 2)');
        expect(warns.join('\n')).toContain('buttons.row()');
    });

    it('карточка (rich_media) остаётся в пределах 7 рядов', () => {
        const { context, warns } = createHarness();
        const buttons = Array.from({ length: 10 }, (_, index) => ({
            title: `Кнопка ${index}`,
            type: null,
            payload: null,
            hide: true,
            options: {},
        }));

        const keyboard = buttonProcessing(buttons, context, { maxRows: 7 });

        expect(keyboard?.Buttons).toHaveLength(7);
        expect(warns.join('\n')).toContain('при максимуме 7');
        expect(warns.join('\n')).toContain('отброшено рядов 3 (кнопок 3)');
    });

    it('учитывает высоту Rows: 13 рядов по 2 строки не помещаются в 24', () => {
        const { context, warns } = createHarness();
        const buttons = Array.from({ length: 13 }, (_, index) => ({
            title: `Кнопка ${index}`,
            type: null,
            payload: null,
            hide: true,
            options: { Rows: 2 },
        }));

        const keyboard = buttonProcessing(buttons, context);

        expect(keyboard?.Buttons).toHaveLength(12);
        expect(warns.join('\n')).toContain('рядов 26 при максимуме 24');
        expect(warns.join('\n')).toContain('отброшено рядов 2 (кнопок 1)');
    });
});
