/**
 * Декларативные аргументы команды: одна схема для разбора ввода, проверки
 * типов и автосправки. Помощник поверх стандартного реестра команд —
 * поиск команд (`addCommand`, приоритет первой зарегистрированной) не меняется:
 * схема вступает в работу внутри обработчика, когда команда уже выбрана.
 */

/**
 * Аргумент-строка: значение без преобразований (фреймворк отдаёт
 * `userCommand` в нижнем регистре — значения будут в нижнем регистре).
 */
export interface IArgString {
    /** Тип аргумента. */
    kind: 'string';
    /** Имя аргумента: ключ в результате `parse()` и часть справки. */
    name: string;
    /** Без значения разбор завершится ошибкой `missing_required`. */
    required?: boolean;
    /** Значение, когда аргумент не передан. */
    defaultValue?: string;
    /** Описание для `help()`. */
    description?: string;
}

/**
 * Аргумент-число: значение проверяется `Number()`, нечисловой ввод —
 * ошибка `bad_number` с указанием токена.
 */
export interface IArgNumber {
    /** Тип аргумента. */
    kind: 'number';
    /** Имя аргумента: ключ в результате `parse()` и часть справки. */
    name: string;
    /** Без значения разбор завершится ошибкой `missing_required`. */
    required?: boolean;
    /** Значение, когда аргумент не передан. */
    defaultValue?: number;
    /** Описание для `help()`. */
    description?: string;
}

/**
 * Флаг: `--имя` в вводе, в результате `true`/`false`. Значения не принимает.
 */
export interface IArgFlag {
    /** Тип аргумента. */
    kind: 'flag';
    /** Имя без дефисов: в вводе пишется `--имя`. */
    name: string;
    /** Описание для `help()`. */
    description?: string;
}

/** Декларация одного аргумента команды. */
export type TCommandArg = IArgString | IArgNumber | IArgFlag;

/** Разобранные аргументы: ключи — имена аргументов схемы. */
export type TCommandArgs = Record<string, string | number | boolean>;

/** Код ошибки разбора: для машинной обработки веток в обработчике. */
export type TCommandParseErrorCode = 'missing_required' | 'bad_number' | 'unknown_token';

/** Успех: аргументы заполнены по схеме, `tokens` — исходные токены без триггера. */
export interface ICommandParseSuccess {
    ok: true;
    args: TCommandArgs;
    tokens: string[];
}

/** Отказ: код, человекочитаемое объяснение и место ошибки. */
export interface ICommandParseFailure {
    ok: false;
    code: TCommandParseErrorCode;
    /** Понятное объяснение с подсказкой использования. */
    error: string;
    /** Имя аргумента, из-за которого разбор не прошёл. */
    argName?: string;
    /** Токен ввода, из-за которого разбор не прошёл. */
    token?: string;
}

/** Результат `parse()`: union по `ok` — вызывающий код обязан разобрать обе ветки. */
export type TCommandParseResult = ICommandParseSuccess | ICommandParseFailure;

/**
 * Опции {@link defineCommand}.
 *
 * @example
 * ```ts
 * const weather = defineCommand({
 *     name: 'weather',
 *     slots: ['погода', 'weather'],
 *     description: 'Прогноз погоды',
 *     args: [
 *         { kind: 'string', name: 'city', required: true, description: 'Город' },
 *         { kind: 'number', name: 'days', defaultValue: 3, description: 'Дней' },
 *         { kind: 'flag', name: 'hourly', description: 'Почасовой прогноз' },
 *     ],
 * });
 *
 * bot.addCommand('weather', [...weather.slots], (_, ctx) => {
 *     const parsed = weather.parse(ctx.userCommand ?? '');
 *     if (!parsed.ok) {
 *         ctx.text = parsed.error; // понятная ошибка с подсказкой использования
 *         return;
 *     }
 *     ctx.text = `Город: ${parsed.args.city}, дней: ${String(parsed.args.days)}`;
 * });
 * ```
 */
export interface ICommandSchemaOptions {
    /** Имя команды — используется в справке и сообщениях об ошибках. */
    name: string;
    /** Триггеры команды (в нижнем регистре, как слоты `addCommand`). */
    slots: readonly string[];
    /** Описание команды для `help()`. */
    description?: string;
    /** Схема аргументов; без неё команда без аргументов. */
    args?: readonly TCommandArg[];
}

/**
 * Схема команды: разбор ввода, проверка типов и справка из одного описания.
 * Создаётся {@link defineCommand}; методы не держат состояния и безопасно
 * вызываются для каждого запроса.
 */
export interface ICommandSchema {
    /** Имя команды из опций. */
    name: string;
    /** Триггеры из опций; в `bot.addCommand` передавайте копией: `[...schema.slots]`. */
    slots: readonly string[];
    /** Схема аргументов из опций. */
    args: readonly TCommandArg[];
    /**
     * Разбирает текст запроса по схеме.
     *
     * Текст до триггера (включая сам триггер) игнорируется: триггер ищется
     * как подстрока — так же, как его ищет реестр команд. Триггера нет —
     * разбор идёт по всему тексту (команда может совпасть по payload
     * или регулярному выражению). Кавычки группируют токен:
     * `погода "новая зеландия" 3` → `city: 'новая зеландия'`, `days: 3`.
     *
     * @param text Текст запроса (обычно `ctx.userCommand`)
     * @returns Успех с аргументами или отказ с понятным объяснением
     */
    parse(text: string): TCommandParseResult;
    /**
     * Справка по команде: строка использования с описанием каждого аргумента.
     * @returns Многострочная справка для отправки пользователю
     */
    help(): string;
}
/**
 * Создаёт схему аргументов команды. Регистрация остаётся за вами:
 * `bot.addCommand(name, [...schema.slots], handler)` — схема разбирает ввод уже
 * внутри обработчика.
 *
 * @param options Имя, триггеры, описание и схема аргументов
 * @returns Схема с методами `parse()` и `help()`
 *
 * @example
 * ```ts
 * const remind = defineCommand({
 *     name: 'remind',
 *     slots: ['напомни'],
 *     description: 'Напоминание',
 *     args: [
 *         { kind: 'number', name: 'minutes', required: true, description: 'Через сколько минут' },
 *         { kind: 'string', name: 'text', required: true, description: 'Текст напоминания' },
 *         { kind: 'flag', name: 'silent', description: 'Без уведомления' },
 *     ],
 * });
 * ```
 */
export function defineCommand(options: ICommandSchemaOptions): ICommandSchema {
    const args = options.args ?? [];
    // Разбор и строка использования собираются один раз при создании схемы:
    // parse() вызывается на каждый запрос, и фильтры с Map на месте были бы
    // лишними аллокациями в горячем пути.
    const positional = args.filter((arg): arg is IArgString | IArgNumber => arg.kind !== 'flag');
    const flags = new Map(
        args.filter((arg): arg is IArgFlag => arg.kind === 'flag').map((arg) => [arg.name, arg]),
    );
    const usage = renderUsage(options.name, options.slots, args);
    return {
        name: options.name,
        slots: options.slots,
        args,
        parse: (text: string): TCommandParseResult =>
            parseBySchema(text, usage, options.slots, positional, flags),
        help: (): string => renderHelp(usage, options.description, args),
    };
}

/**
 * Разбирает текст по схеме: отрезает триггер, токенизирует остальное,
 * заполняет аргументы по порядку и проверяет типы.
 * @param text Текст запроса
 * @param usage Строка использования для сообщений об ошибках (собрана заранее)
 * @param slots Триггеры команды — для отсечения текста до триггера
 * @param positional Позиционные аргументы схемы в порядке объявления
 * @param flags Флаги схемы по имени
 */
function parseBySchema(
    text: string,
    usage: string,
    slots: readonly string[],
    positional: readonly (IArgString | IArgNumber)[],
    flags: ReadonlyMap<string, IArgFlag>,
): TCommandParseResult {
    const tokens = tokenize(stripTrigger(text, slots));
    const values: TCommandArgs = {};
    for (const arg of flags.values()) {
        values[arg.name] = false;
    }

    let position = 0;
    for (const token of tokens) {
        if (token.startsWith('--') && token.length > 2) {
            const flag = flags.get(token.slice(2));
            if (!flag) {
                return {
                    ok: false,
                    code: 'unknown_token',
                    error: `Неизвестный флаг "${token}". ${usage}`,
                    token,
                };
            }
            values[flag.name] = true;
            continue;
        }
        const arg = positional[position];
        if (!arg) {
            return {
                ok: false,
                code: 'unknown_token',
                error: `Лишний аргумент "${token}" — команда принимает ${String(positional.length)} значений. ${usage}`,
                token,
            };
        }
        if (arg.kind === 'number') {
            const value = Number(token);
            // Пустая кавычка/пробелы дают Number('') === 0: это не число.
            if (token.trim() === '' || !Number.isFinite(value)) {
                return {
                    ok: false,
                    code: 'bad_number',
                    error: `"${token}" — не число, а "${arg.name}" должен быть числом. ${usage}`,
                    argName: arg.name,
                    token,
                };
            }
            values[arg.name] = value;
        } else {
            values[arg.name] = token;
        }
        position += 1;
    }

    // Позиционные аргументы, до которых разбор не дошёл: обязательные — ошибка,
    // с defaultValue — подставить, остальные — просто отсутствуют в результате.
    for (const arg of positional.slice(position)) {
        if (arg.defaultValue !== undefined) {
            values[arg.name] = arg.defaultValue;
        } else if (arg.required) {
            return missingRequired(arg.name, usage);
        }
    }
    return { ok: true, args: values, tokens };
}

/** Единый текст ошибки «обязательный аргумент не передан». */
function missingRequired(name: string, usage: string): ICommandParseFailure {
    return {
        ok: false,
        code: 'missing_required',
        error: `Не хватает обязательного аргумента "${name}". ${usage}`,
        argName: name,
    };
}

/**
 * Отрезает текст до триггера включительно. Триггер — подстрока ввода
 * (реестр команд матчит слоты так же), при совпадении нескольких слотов
 * в одной позиции берётся самый длинный. Триггера нет — весь текст считается
 * аргументами (команда могла совпасть по payload или регулярному выражению).
 */
function stripTrigger(text: string, slots: readonly string[]): string {
    let foundAt = -1;
    let foundLength = 0;
    const lower = text.toLowerCase();
    for (const slot of slots) {
        if (!slot) {
            continue;
        }
        const at = lower.indexOf(slot.toLowerCase());
        if (at === -1) {
            continue;
        }
        if (foundAt === -1 || at < foundAt || (at === foundAt && slot.length > foundLength)) {
            foundAt = at;
            foundLength = slot.length;
        }
    }
    return foundAt === -1 ? text : text.slice(foundAt + foundLength);
}

/**
 * Разбивает текст на токены: пробелы — разделители, кавычки ("…", '…')
 * в начале токена группируют его с пробелами. Кавычка/апостроф внутри слова —
 * обычный символ (O'Brien, rock'n'roll). Незакрытая кавычка забирает текст
 * до конца — молчаливо, но предсказуемо: пользователь видит, как значение
 * попало в аргумент, и поправит кавычку.
 */
function tokenize(text: string): string[] {
    const tokens: string[] = [];
    let current = '';
    let quote: string | null = null;
    let started = false;
    for (const char of text) {
        if (quote) {
            if (char === quote) {
                quote = null;
                continue;
            }
            current += char;
            continue;
        }
        if (char === '"' || char === "'") {
            if (!started && !current) {
                quote = char;
                started = true;
                continue;
            }
            current += char;
            started = true;
            continue;
        }
        if (char === ' ' || char === '\t' || char === '\n') {
            if (started || current) {
                tokens.push(current);
            }
            current = '';
            started = false;
            continue;
        }
        current += char;
        started = true;
    }
    if (started || current) {
        tokens.push(current);
    }
    return tokens;
}

/**
 * Строка использования: `weather погода <city> [days] [--hourly]`.
 * Обязательные аргументы — в <>, необязательные — в [].
 */
function renderUsage(name: string, slots: readonly string[], args: readonly TCommandArg[]): string {
    const trigger = slots[0] ?? '';
    const parts = [name, trigger].filter(Boolean);
    for (const arg of args) {
        const view = arg.kind === 'flag' ? `--${arg.name}` : arg.name;
        parts.push(arg.kind !== 'flag' && arg.required ? `<${view}>` : `[${view}]`);
    }
    return `Использование: ${parts.join(' ')}`;
}

/**
 * Полная справка: строка использования, описание команды и по строке
 * на каждый аргумент.
 * @param usage Строка использования (собрана заранее)
 * @param description Описание команды
 * @param args Схема аргументов
 */
function renderHelp(
    usage: string,
    description: string | undefined,
    args: readonly TCommandArg[],
): string {
    const lines: string[] = [usage];
    if (description) {
        lines[0] = `${lines[0]} — ${description}`;
    }
    for (const arg of args) {
        if (arg.kind === 'flag') {
            lines.push(`--${arg.name} (флаг)${arg.description ? ` — ${arg.description}` : ''}`);
            continue;
        }
        const kind = arg.kind === 'number' ? 'число' : 'строка';
        const required = arg.required ? ', обязательно' : '';
        const def =
            arg.defaultValue !== undefined ? `, по умолчанию ${String(arg.defaultValue)}` : '';
        lines.push(
            `${arg.name} (${kind}${required}${def})${arg.description ? ` — ${arg.description}` : ''}`,
        );
    }
    return lines.join('\n');
}
