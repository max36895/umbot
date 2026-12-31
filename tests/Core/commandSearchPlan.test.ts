/**
 * План поиска команд через Bot.run: индекс строковых слотов, префильтр
 * регулярок и группы. Инвариант — точное совпадение строкового слота
 * проверяется раньше подстрок и регулярок, а среди кандидатов одного этапа
 * побеждает команда, зарегистрированная раньше других.
 */
import { Bot, BotController, TSlots } from '../../src';
import { VkAdapter } from '../../src/plugins';
import { LiteralIndex } from '../../src/core/utils/LiteralIndex';
import { anchoredLiteralPrefix } from '../../src/core/utils/RegexPrefilter';
import { __$usedRe2 } from '../../src/utils/standard/RegExp';

class NoopController extends BotController {
    action(): void {
        // Интенты (welcome/help) тоже не должны уходить в сеть VK.
        this.skipAutoReply = true;
    }
}

interface IHarness {
    bot: Bot;
    add(name: string, slots: TSlots, isPattern?: boolean): void;
    addExact(name: string, slots: string[]): void;
    ask(text: string): Promise<string | null>;
}

function createHarness(groupMode: 'auto' | 'group' | 'no-group' = 'auto'): IHarness {
    const bot = new Bot();
    bot.setLogger({ error: () => {}, warn: () => {}, log: () => {} });
    bot.use(new VkAdapter('t', { vk_load_user_info: false }));
    bot.setAppConfig({ isLocalStorage: false });
    bot.initBotController(NoopController);
    bot.setCommandGroupMode(groupMode);
    let hit: string | null = null;
    bot.addCommand('*', [], (_, ctx) => {
        hit = '*';
        ctx.skipAutoReply = true;
    });
    let id = 0;
    return {
        bot,
        add(name, slots, isPattern = false): void {
            bot.addCommand(
                name,
                slots,
                (_, ctx) => {
                    hit = name;
                    ctx.skipAutoReply = true;
                },
                isPattern,
            );
        },
        addExact(name, slots): void {
            // isExact недоступен через Bot.addCommand — только через реестр
            // (так регистрируют действия кнопок defineAction/addAction)
            bot.getAppContext().command.addCommand(
                name,
                slots,
                (_, ctx) => {
                    hit = name;
                    ctx.skipAutoReply = true;
                },
                false,
                true,
            );
        },
        async ask(text): Promise<string | null> {
            hit = null;
            id++;
            await bot.run('vk', {
                type: 'message_new',
                group_id: 1,
                object: { message: { id, from_id: 7, peer_id: 7, text } },
            });
            return hit;
        },
    };
}

/** Добавляет N литеральных команд-заглушек: от 16 штук включается индекс. */
function addFiller(h: IHarness, count: number, prefix = 'filler'): void {
    for (let i = 0; i < count; i++) {
        h.add(`${prefix}_${i}`, [`${prefix}_слот_${i}`]);
    }
}

/** Ждёт отложенную сборку плана и групп регулярок. */
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 80));

describe('План поиска команд', () => {
    it.each([
        ['^order_[0-9]+$', '', 'order_'],
        ['^order?[0-9]+$', '', 'orde'],
        ['^ord*[0-9]+$', '', null],
        ['^order|refund', '', null],
        ['^order_', 'i', null],
        ['^order_', 'm', null],
        ['order_', '', null],
        ['^order_(?<number>[0-9]+)', 'u', 'order_'],
    ])('выделяет только обязательное начало слота %s с флагами %s', (source, flags, expected) => {
        expect(anchoredLiteralPrefix(source, flags)).toBe(expected);
    });

    it.each(['auto', 'group'] as const)(
        'флаги RegExp с isPattern сохраняются при группировке %s',
        async (mode) => {
            const h = createHarness(mode);
            try {
                h.add('sticky', [/sticky/y, /second/i]);
                for (let i = 0; i < 305; i++) {
                    h.add('pad' + i, [new RegExp('^pad' + i + '$')], true);
                }
                h.add('yes', [/^yes$/], true);
                h.add('yesterday', [/^yesterday$/], true);
                h.add('literal', ['a{']);
                h.add('mixed', [/^only$/, '^word$', 'a{'], true);
                await settle();
                expect(await h.ask('a{')).toBe('literal');
                expect(await h.ask('word')).toBe('mixed');
                expect(await h.ask('first\nonly')).toBe('mixed');
                expect(await h.ask('no\nyes')).toBe('*');
                expect(await h.ask('yes')).toBe('yes');
                for (let i = 0; i < 3; i++) {
                    expect(await h.ask('sticky')).toBe('sticky');
                }
            } finally {
                await h.bot.close();
            }
        },
    );

    it.each(['no-group', 'group', 'auto'] as const)(
        'ранняя смешанная isPattern-команда с RegExp-слотом сохраняет приоритет (%s)',
        async (mode) => {
            const h = createHarness(mode);
            try {
                for (let i = 0; i < 310; i++) {
                    h.add('pad' + i, [new RegExp('^pad' + i + '$')], true);
                }
                // RegExp-слот без ium в группе должен проверяться с ium, как и
                // скомпилированное выражение команды (иначе early уступал late).
                h.add('early', [/ABC/, 'zzz'], true);
                h.add('late', ['xyz'], true);
                await settle();
                expect(await h.ask('xyz abc')).toBe('early');
                expect(await h.ask('zzz')).toBe('early');
            } finally {
                await h.bot.close();
            }
        },
    );

    it('в режиме auto проверяет один слот по префиксу и сохраняет победителя и именованные группы', async () => {
        const automatic = createHarness('auto');
        const explicit = createHarness('group');
        const resolved: string[][] = [[], []];
        try {
            for (const [index, h] of [automatic, explicit].entries()) {
                for (let i = 0; i < 300; i++) {
                    h.add('preset' + i, [new RegExp('^preset' + i + '_[0-9]+$')]);
                }
                h.add('literal-priority', ['priority']);
                h.bot.addCommand('order', [/^order_(?<quantity>[0-9]+)_priority$/], (_, ctx) => {
                    resolved[index]?.push(ctx.match?.groups?.quantity ?? '');
                    ctx.skipAutoReply = true;
                });
                h.bot.addCommand('quantity', [/^quantity_(?<amount>[0-9]+)$/], (_, ctx) => {
                    resolved[index]?.push(ctx.match?.groups?.amount ?? '');
                    ctx.skipAutoReply = true;
                });
            }
            await settle();
            const prefixes = automatic.bot.getAppContext().command.getSearchPlan().groupPrefixes;
            expect(prefixes?.size ?? 0).toBe(__$usedRe2 ? 0 : 1);
            expect(explicit.bot.getAppContext().command.getSearchPlan().groupPrefixes).toBeNull();
            for (const text of ['quantity_12', 'order_2_priority', 'x quantity_5', 'quantity_no']) {
                expect(await automatic.ask(text)).toBe(await explicit.ask(text));
            }
            expect(resolved).toEqual([['12'], ['12']]);

            automatic.bot.removeCommand('quantity');
            await settle();
            expect(await automatic.ask('quantity_12')).toBe('*');
        } finally {
            await Promise.all([automatic.bot.close(), explicit.bot.close()]);
        }
    });

    it('в режиме auto оставляет общий поиск для слота с переопределённым test', async () => {
        const h = createHarness();
        try {
            for (let i = 0; i < 300; i++) {
                h.add('preset' + i, [new RegExp('^preset' + i + '_[0-9]+$')]);
            }
            const slot = /^order_[0-9]+$/;
            slot.test = slot.test.bind(slot);
            h.add('first', [slot]);
            h.add('second', [/^quantity_[0-9]+$/]);
            await settle();
            const plan = h.bot.getAppContext().command.getSearchPlan();
            expect(plan.groups.some(Boolean)).toBe(true);
            expect(plan.groupPrefixes).toBeNull();
            expect(await h.ask('order_4')).toBe('first');
        } finally {
            await h.bot.close();
        }
    });

    it('в режиме auto оставляет общий поиск для участников с одинаковым префиксом', async () => {
        const h = createHarness();
        try {
            for (let i = 0; i < 300; i++) {
                h.add('preset' + i, [new RegExp('^preset' + i + '_[0-9]+$')]);
            }
            h.add('first', [/^order_[a-z]+$/]);
            h.add('second', [/^order_[0-9]+$/]);
            await settle();
            const plan = h.bot.getAppContext().command.getSearchPlan();
            expect(plan.groups.some(Boolean)).toBe(true);
            expect(plan.groupPrefixes).toBeNull();
            expect(await h.ask('order_7')).toBe('second');
            expect(await h.ask('order_ru')).toBe('first');
            expect(await h.ask('order_!')).toBe('*');
        } finally {
            await h.bot.close();
        }
    });

    it.each([
        [
            ['кот', 3],
            ['код', 7],
        ],
        [
            ['', 9],
            ['кот', 3],
            ['котик', 1],
        ],
        [
            ['🌍', 4],
            ['🌎', 2],
        ],
        [
            ['лес', 0],
            ['кот', 3],
        ],
    ] satisfies [string, number][][])(
        'индекс подстрок сохраняет приоритет для короткого, редкого и плотного входа (%j)',
        (...patterns: [string, number][]) => {
            const index = new LiteralIndex(patterns);
            for (const text of [
                '',
                'мимо',
                'кот и код',
                'котик и лес',
                'ц'.repeat(150) + 'код и кот',
                'к'.repeat(200) + 'котик',
                'к'.repeat(200),
                '🌍'.repeat(100) + '🌎',
            ]) {
                const positions = patterns
                    .filter(([slot]) => text.includes(slot))
                    .map(([, position]) => position);
                expect(index.firstMatch(text)).toBe(positions.length ? Math.min(...positions) : -1);
            }
        },
    );

    it('индекс подстрок: побеждает команда, зарегистрированная раньше, а не стоящая раньше в тексте', async () => {
        const h = createHarness();
        h.add('order', ['заказ']);
        addFiller(h, 20);
        h.add('delivery', ['доставка']);
        await settle();

        expect(await h.ask('доставка и заказ')).toBe('order');
        expect(await h.ask('только доставка')).toBe('delivery');
        expect(await h.ask('подскажите filler_слот_7 пожалуйста')).toBe('filler_7');
        expect(await h.ask('неизвестная фраза')).toBe('*');
    });

    it('индекс подстрок на длинном тексте с разными первыми буквами команд выбирает того же победителя', async () => {
        const h = createHarness();
        const first = 'абвгдежзиклмнопрстуфхцчшщэюяabcdefghijklmnopqrstuvwxyz';
        for (let i = 0; i < 40; i++) {
            h.add(`cmd_${i}`, [`${first[i]}команда_${i}_`]);
        }
        h.add('late', ['start']);
        await settle();
        // Длиннее порога пропуска корня (128); буквы заполнителя — корневые для команд.
        const filler = 'длинный текст без совпадений '.repeat(8);

        expect(await h.ask(`${filler} здесь только кириллица ${filler}`)).toBe('*');
        expect(await h.ask(`${filler} open start please ${filler}`)).toBe('late');
        expect(await h.ask(`start ${filler} ${first[38]}команда_38_ ${filler}`)).toBe('cmd_38');
        expect(await h.ask(`start ${filler} ${first[0]}команда_0_ ${filler}`)).toBe('cmd_0');
    });

    it('регулярка, зарегистрированная раньше, побеждает подстроку литеральной команды', async () => {
        const h = createHarness();
        h.add('number', [/\d{3}/]);
        addFiller(h, 20);
        h.add('text', ['код']);
        await settle();

        expect(await h.ask('код 123')).toBe('number');
        expect(await h.ask('код без цифр')).toBe('text');
    });

    it('префильтр: регулярки без обязательной подстроки проверяются всегда', async () => {
        const h = createHarness();
        for (let i = 0; i < 20; i++) {
            h.add(`re_${i}`, [new RegExp(`команда_${i}_\\d+`)]);
        }
        h.add('yes_no', [/(да|нет)/]);
        await settle();

        expect(await h.ask('команда_13_42')).toBe('re_13');
        expect(await h.ask('наверное да')).toBe('yes_no');
        expect(await h.ask('запрос_x_1')).toBe('*');
    });

    it('префильтр не теряет кандидата, когда у многих команд в тексте найдено несколько подстрок', async () => {
        const h = createHarness();
        // У каждой команды две обязательные подстроки, обе есть в тексте, но
        // регулярки не совпадают (нет цифр). Кандидатов больше, чем команд.
        for (let i = 0; i < 20; i++) {
            h.add(`noise_${i}`, [/альфа\d/, /гамма\d/]);
        }
        h.add('target', [/бета\d/]);
        await settle();

        expect(await h.ask('альфа гамма бета7')).toBe('target');
    });

    it('группы регулярок с префильтром находят нужную команду группы', async () => {
        const h = createHarness('group');
        for (let i = 0; i < 40; i++) {
            h.add(`g_${i}`, [`группа_${i}_\\d+`], true);
        }
        await settle();

        expect(await h.ask('текст группа_0_1')).toBe('g_0');
        expect(await h.ask('группа_27_9 в конце')).toBe('g_27');
        expect(await h.ask('группа_39_5')).toBe('g_39');
        expect(await h.ask('группа_40_5')).toBe('*');
    });

    it('до отложенной сборки поиск идёт простым планом, после 64 поисков строится полный', async () => {
        const h = createHarness();
        addFiller(h, 20);
        const reg = h.bot.getAppContext().command;
        // Запрос сразу после регистрации (serverless): индексы ещё не нужны.
        expect(await h.ask('подскажите filler_слот_3')).toBe('filler_3');
        expect(reg.getSearchPlan().literal).toBeNull();
        // Цикл без выхода в event loop: таймер не срабатывает, но после 64 поисков
        // полный план строится на пути запроса.
        for (let i = 0; i < 70; i++) {
            reg.getSearchPlan();
        }
        expect(reg.getSearchPlan().literal).not.toBeNull();
        expect(await h.ask('подскажите filler_слот_7')).toBe('filler_7');
    });

    it('план пересобирается после регистрации команды во время работы', async () => {
        const h = createHarness();
        addFiller(h, 20);
        await settle();
        expect(await h.ask('новая фраза')).toBe('*');

        h.add('late', ['новая']);
        expect(await h.ask('новая фраза')).toBe('late');
    });
});

describe('Перерегистрация и удаление команд', () => {
    it('перезаписанная команда не срабатывает на старую фразу и сохраняет приоритет', async () => {
        const h = createHarness();
        h.add('greet', ['котик']);
        h.add('other', ['здравствуй', 'добрый']);
        h.add('greet', ['добрый']);
        await settle();

        // Старая фраза больше не вызывает команду (ни точным, ни частичным совпадением).
        expect(await h.ask('котик')).toBe('*');
        expect(await h.ask('ну котик')).toBe('*');
        // Команда осталась на прежнем месте: при общем слоте она раньше, чем other.
        expect(await h.ask('добрый вечер')).toBe('greet');
    });

    it('перерегистрация в индексе подстрок: старый слот тоже забыт', async () => {
        const h = createHarness();
        h.add('greet', ['котик']);
        addFiller(h, 20);
        h.add('greet', ['собачка']);
        await settle();

        expect(await h.ask('ну котик')).toBe('*');
        expect(await h.ask('ну собачка')).toBe('greet');
    });

    it('перерегистрация участника группы регулярок: соседние команды группы находятся', async () => {
        const h = createHarness('group');
        h.add('g0', [/alpha\d/]);
        h.add('g1', [/beta\d/]);
        h.add('g2', [/gamma\d/]);
        h.add('g1', ['beta']);
        addFiller(h, 20);
        await settle();

        expect(await h.ask('beta1')).toBe('g1');
        expect(await h.ask('gamma1')).toBe('g2');
        expect(await h.ask('alpha1')).toBe('g0');
    });

    it('перерегистрация, отклонённая strictMode, удаляет команду', async () => {
        const h = createHarness();
        h.add('danger', ['безопасно']);
        h.bot.setAppMode('strict_prod');
        // Намеренно опасная регулярка: strictMode обязан её отклонить.
        // eslint-disable-next-line security/detect-unsafe-regex
        h.add('danger', [/(a+)+$/]);
        await settle();

        expect(await h.ask('безопасно')).toBe('*');
    });

    it('removeCommand не удаляет точное совпадение, которое принадлежит другой команде', async () => {
        const h = createHarness();
        h.add('first', ['общий']);
        h.add('second', ['общий', 'второй']);
        h.bot.removeCommand('second');
        await settle();

        expect(await h.ask('общий')).toBe('first');
        expect(await h.ask('второй')).toBe('*');
    });
});

describe('Дифференциальный тест: план поиска против эталонного перебора', () => {
    interface IReg {
        name: string;
        slots: (string | RegExp)[];
        isPattern: boolean;
        isExact: boolean;
    }

    /** Детерминированный ГПСЧ: случайный порядок регистрации без flaky-падений. */
    function lcg(seed: number): () => number {
        let s = seed >>> 0;
        return () => (s = (s * 1664525 + 1013904223) >>> 0) / 0x100000000;
    }

    /**
     * Эталон: задокументированная семантика поиска линейным перебором —
     * точное совпадение строкового слота, затем перебор в порядке регистрации
     * (подстрока для литералов, test() для регулярок; isExact только точно).
     */
    function referenceWinner(regs: IReg[], rawText: string): string | null {
        const text = rawText.toLowerCase().trim();
        // Слот принадлежит команде, зарегистрировавшей его первой (#exactMatchMap).
        for (const reg of regs) {
            if (reg.isPattern) {
                continue;
            }
            for (const slot of reg.slots) {
                if (typeof slot === 'string' && slot === text) {
                    return reg.name;
                }
            }
        }
        for (const reg of regs) {
            if (reg.isExact || reg.slots.length === 0) {
                continue;
            }
            for (const slot of reg.slots) {
                if (typeof slot === 'string') {
                    if (reg.isPattern ? new RegExp(slot, 'ium').test(text) : text.includes(slot)) {
                        return reg.name;
                    }
                } else if (
                    // Явный isPattern с несколькими слотами компилирует RegExp-слоты с ium,
                    // как и объединённое выражение (одиночный RegExp сохраняет свои флаги).
                    (reg.isPattern && reg.slots.length > 1
                        ? new RegExp(slot.source, 'ium')
                        : slot
                    ).test(text)
                ) {
                    return reg.name;
                }
            }
        }
        return null;
    }

    it('победитель совпадает с эталоном на смешанных литеральных, exact и pattern командах', async () => {
        const rnd = lcg(20261025);
        const regs: IReg[] = [];
        // Литералы с пересекающимися подстроками ('кот' ⊂ 'котёнок'): ≥16 — включится индекс
        const words = ['кот', 'котёнок', 'код', 'кодовое', 'сок', 'нос'];
        for (let i = 0; i < 18; i++) {
            regs.push({
                name: `lit_${i}`,
                slots: [words[i % words.length] as string],
                isPattern: false,
                isExact: false,
            });
        }
        // Действия кнопок: срабатывают только на точный текст
        regs.push({ name: 'act_buy', slots: ['купить'], isPattern: false, isExact: true });
        regs.push({ name: 'act_code', slots: ['код'], isPattern: false, isExact: true });
        // Регулярки и pattern-команды с обязательной подстрокой: ≥16 — включится префильтр
        for (let i = 0; i < 10; i++) {
            regs.push({
                name: `re_${i}`,
                slots: [new RegExp(`число_${i}_\\d+`)],
                isPattern: false,
                isExact: false,
            });
            regs.push({
                name: `pat_${i}`,
                slots: [`токен_${i}_\\d+`],
                isPattern: true,
                isExact: false,
            });
        }
        // Явный isPattern со смешанными слотами: RegExp-слот без флага `i` ищется
        // с ium, как и объединённое выражение команды.
        for (let i = 0; i < 6; i++) {
            regs.push({
                name: `mixed_${i}`,
                slots: [new RegExp(`^СМЕШАН_${i}_\\d+$`), `лишний_${i}`],
                isPattern: true,
                isExact: false,
            });
        }
        // Перемешиваем порядок регистрации — среди кандидатов одного этапа побеждает зарегистрированная раньше
        for (let i = regs.length - 1; i > 0; i--) {
            const j = Math.floor(rnd() * (i + 1));
            const tmp = regs[i] as IReg;
            regs[i] = regs[j] as IReg;
            regs[j] = tmp;
        }

        const h = createHarness();
        for (const reg of regs) {
            if (reg.isExact) {
                h.addExact(reg.name, reg.slots as string[]);
            } else {
                h.add(reg.name, reg.slots as TSlots, reg.isPattern);
            }
        }

        // Входы: точный текст слота, подстрока внутри фразы, совпадение регулярок, шум
        const inputs: string[] = [];
        for (const reg of regs) {
            for (const slot of reg.slots) {
                if (typeof slot === 'string' && !reg.isPattern) {
                    inputs.push(slot, `скажи ${slot} пожалуйста`);
                }
            }
        }
        for (let i = 0; i < 10; i++) {
            inputs.push(`число_${i}_4${i}`, `токен_${i}_7`);
        }
        for (let i = 0; i < 6; i++) {
            inputs.push(`смешан_${i}_7`, `лишний_${i}`);
        }
        inputs.push('купить', 'а не купить ли нам', 'совершенно посторонняя фраза');

        // Простой план (до отложенной сборки), затем полный (индекс + префильтр):
        // приоритет точного литерала и порядок регистрации обязаны держаться на обоих.
        for (const input of inputs) {
            expect(await h.ask(input)).toBe(referenceWinner(regs, input) ?? '*');
        }
        await settle();
        for (const input of inputs) {
            expect(await h.ask(input)).toBe(referenceWinner(regs, input) ?? '*');
        }
        await h.bot.close();
    });

    it('победитель совпадает с эталоном после удаления, перерегистрации и смены слотов', async () => {
        for (const mode of ['auto', 'group'] as const) {
            const h = createHarness(mode);
            const regs: IReg[] = [];
            const addReg = (reg: IReg): void => {
                const index = regs.findIndex((item) => item.name === reg.name);
                if (index === -1) {
                    regs.push(reg);
                } else {
                    regs[index] = reg;
                }
                if (reg.isExact) {
                    h.addExact(reg.name, reg.slots as string[]);
                } else {
                    h.add(reg.name, reg.slots as TSlots, reg.isPattern);
                }
            };
            const removeReg = (name: string): void => {
                h.bot.removeCommand(name);
                const index = regs.findIndex((item) => item.name === name);
                if (index !== -1) {
                    regs.splice(index, 1);
                }
            };

            const words = ['кот', 'котёнок', 'код', 'сок', 'нос'];
            for (let i = 0; i < 18; i++) {
                addReg({
                    name: `lit_${i}`,
                    slots: [words[i % words.length] as string],
                    isPattern: false,
                    isExact: false,
                });
            }
            addReg({
                name: 'act_a',
                slots: ['купить'],
                isPattern: false,
                isExact: true,
            });
            addReg({
                name: 'act_b',
                slots: ['купить', 'код'],
                isPattern: false,
                isExact: true,
            });
            for (let i = 0; i < 6; i++) {
                addReg({
                    name: `re_${i}`,
                    slots: [new RegExp(`число_${i}_\\d+`)],
                    isPattern: false,
                    isExact: false,
                });
            }
            for (let i = 0; i < 6; i++) {
                addReg({
                    name: `pat_${i}`,
                    slots: [`токен_${i}_\\d+`],
                    isPattern: true,
                    isExact: false,
                });
            }
            // В режиме group команда попадает в общую группу с ium: член группы
            // проверяется по __$patternSlots, а не по исходному RegExp без флага.
            addReg({
                name: 'mixed_0',
                slots: [new RegExp('^СМЕШАН_\\d+$'), 'смесь'],
                isPattern: true,
                isExact: false,
            });

            // Удаление победителя literal-слота, перерегистрация exact-команд и
            // смена слотов у существующей команды: позиция в реестре сохраняется.
            removeReg('lit_0');
            removeReg('act_a');
            addReg({ name: 'act_a', slots: ['купить'], isPattern: false, isExact: true });
            addReg({ name: 'act_b', slots: ['акция'], isPattern: false, isExact: true });
            addReg({ name: 'lit_3', slots: ['кот'], isPattern: false, isExact: false });
            // Пересборка групп после удаления хоста, смены слота участника и
            // повторного добавления pattern-команды.
            removeReg('re_0');
            addReg({
                name: 're_1',
                slots: [new RegExp('число_1_\\d+_new')],
                isPattern: false,
                isExact: false,
            });
            removeReg('pat_2');
            addReg({
                name: 'pat_2',
                slots: ['токен_2_\\d+'],
                isPattern: true,
                isExact: false,
            });

            const inputs = [
                'кот',
                'котёнок',
                'код',
                'сок',
                'нос',
                'купить',
                'акция',
                'скажи кот пожалуйста',
                'код 123',
                'число_1_9_new',
                'число_2_5',
                'смешан_7',
                'сказать смесь',
                'токен_2_7',
                'токен_4_8',
                'совершенно посторонняя фраза',
            ];
            for (const input of inputs) {
                expect(await h.ask(input)).toBe(referenceWinner(regs, input) ?? '*');
            }
            await settle();
            for (const input of inputs) {
                expect(await h.ask(input)).toBe(referenceWinner(regs, input) ?? '*');
            }
            await h.bot.close();
        }
    });
});
