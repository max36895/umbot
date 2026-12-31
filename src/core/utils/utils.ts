const REG_PIPE = /\([^)]*\|[^)]*\)/;
const REG_EV1 = /\([^)]*(\w)\1+[^)]*\|/;
const REG_EV2 = /\([^)]*[+*{][^)]*\|/;

/**
 * Атом регулярного выражения для анализа пересечений.
 * `neg` — непрозрачный класс (`\p{...}`, некорректный escape): консервативно
 * считается пересекающимся с любым атомом. Известные отрицательные классы
 * (`.`, `\W`/`\D`/`\S`, `[^...]`) хранятся как обычный `class` с `negated: true`
 * и набором исключённых диапазонов — так пересечение с другими классами точное.
 *
 * `innerBody` — тело группы `(...)`: парсится для рекурсивного анализа
 * квантификаторных лестниц внутри (группа как единый атом их не видит).
 */
type TPatternAtom =
    | { t: 'neg' }
    | { t: 'class'; ranges: [number, number][]; negated?: boolean }
    | { t: 'group'; body: string };

/** Флаги регулярного выражения, влияющие на разбор атомов и классов. */
interface IRegexScanFlags {
    readonly ignoreCase: boolean;
    readonly dotAll: boolean;
}

/**
 * Результат разбора атома: сам атом, позиция следующего символа и признаки.
 */
type TParsedAtom = {
    atom: TPatternAtom;
    next: number;
    /**
     * Тело группы `(...)`: для рекурсивного анализа лестниц внутри.
     */
    innerBody?: string;
    /**
     * Backreference `\1`–`\9`: повтор группы амбивалентной длины.
     */
    isBackreference?: boolean;
};

const ATOM_DIGIT: [number, number][] = [[48, 57]];
const ATOM_WORD: [number, number][] = [
    [48, 57],
    [65, 90],
    [95, 95],
    [97, 122],
];
/**
 * Пробельные символы `\s` по спецификации ECMAScript: включая неразрывный
 * пробел и юникодные пробелы — `\s` и `\u00a0` пересекаются.
 */
const ATOM_SPACE: [number, number][] = [
    [9, 13],
    [32, 32],
    [0xa0, 0xa0],
    [0x1680, 0x1680],
    [0x2000, 0x200a],
    [0x2028, 0x2029],
    [0x202f, 0x202f],
    [0x205f, 0x205f],
    [0x3000, 0x3000],
    [0xfeff, 0xfeff],
];

/** Максимальный кодпоинт Unicode — граница для дополнения классов. */
const MAX_CODE_POINT = 0x10ffff;

/**
 * Приводит набор диапазонов к непересекающемуся отсортированному виду,
 * обрезая значения по диапазону Unicode.
 * @param ranges Исходные диапазоны
 * @returns Нормализованные диапазоны
 */
function normalizeRanges(ranges: readonly (readonly [number, number])[]): [number, number][] {
    const sorted = ranges
        .map(([lo, hi]): [number, number] => [
            Math.max(0, Math.min(lo, hi)),
            Math.min(MAX_CODE_POINT, Math.max(lo, hi)),
        ])
        .filter(([lo, hi]) => lo <= hi)
        .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const merged: [number, number][] = [];
    for (const [lo, hi] of sorted) {
        const last = merged[merged.length - 1];
        if (last && lo <= last[1] + 1) {
            if (hi > last[1]) {
                last[1] = hi;
            }
        } else {
            merged.push([lo, hi]);
        }
    }
    return merged;
}

/**
 * Пересекаются ли два нормализованных набора диапазонов.
 * @param a Первый набор
 * @param b Второй набор
 * @returns true при наличии общих кодов
 */
function rangesOverlap(
    a: readonly (readonly [number, number])[],
    b: readonly (readonly [number, number])[],
): boolean {
    let i = 0;
    let j = 0;
    while (i < a.length && j < b.length) {
        const ra = a[i];
        const rb = b[j];
        if (!ra || !rb) {
            break;
        }
        if (ra[0] <= rb[1] && rb[0] <= ra[1]) {
            return true;
        }
        if (ra[1] < rb[1]) {
            i++;
        } else {
            j++;
        }
    }
    return false;
}

/**
 * Покрывает ли набор исключённых диапазонов весь целевой набор.
 * @param excluded Нормализованные диапазоны исключений
 * @param target Нормализованные проверяемые диапазоны
 * @returns true, если каждый код из target входит в excluded
 */
function rangesCover(
    excluded: readonly (readonly [number, number])[],
    target: readonly (readonly [number, number])[],
): boolean {
    let j = 0;
    for (const [lo, hi] of target) {
        let cursor = lo;
        while (j < excluded.length) {
            const range = excluded[j];
            if (!range || range[1] < cursor) {
                j++;
                continue;
            }
            if (range[0] > cursor || range[0] > hi) {
                break;
            }
            cursor = Math.max(cursor, range[1] + 1);
            if (cursor > hi) {
                break;
            }
            j++;
        }
        if (cursor <= hi) {
            return false;
        }
    }
    return true;
}

/**
 * Пересечение двух нормализованных наборов диапазонов.
 * @param a Первый набор
 * @param b Второй набор
 * @returns Общие диапазоны
 */
function rangesIntersect(
    a: readonly (readonly [number, number])[],
    b: readonly (readonly [number, number])[],
): [number, number][] {
    const out: [number, number][] = [];
    let i = 0;
    let j = 0;
    while (i < a.length && j < b.length) {
        const ra = a[i];
        const rb = b[j];
        if (!ra || !rb) {
            break;
        }
        const lo = Math.max(ra[0], rb[0]);
        const hi = Math.min(ra[1], rb[1]);
        if (lo <= hi) {
            out.push([lo, hi]);
        }
        if (ra[1] < rb[1]) {
            i++;
        } else {
            j++;
        }
    }
    return out;
}

/**
 * Разность двух нормализованных наборов диапазонов (`a` без `b`).
 * @param a Уменьшаемое
 * @param b Вычитаемое
 * @returns Диапазоны `a`, не входящие в `b`
 */
function rangesSubtract(
    a: readonly (readonly [number, number])[],
    b: readonly (readonly [number, number])[],
): [number, number][] {
    const out: [number, number][] = [];
    for (const [lo, hi] of a) {
        let start = lo;
        for (const [bLo, bHi] of b) {
            if (bHi < start) {
                continue;
            }
            if (bLo > hi) {
                break;
            }
            if (bLo > start) {
                out.push([start, Math.min(hi, bLo - 1)]);
            }
            start = Math.max(start, bHi + 1);
            if (start > hi) {
                break;
            }
        }
        if (start <= hi) {
            out.push([start, hi]);
        }
    }
    return out;
}

/**
 * Проверяет пересечение двух наборов кодпоинтов. Группы и непрозрачные
 * `neg`-классы считаются пересекающимися со всем; обычные и отрицательные
 * классы сравниваются по фактическим множествам кодов.
 */
function atomsOverlap(a: TPatternAtom, b: TPatternAtom): boolean {
    if (a.t === 'neg' || b.t === 'neg' || a.t === 'group' || b.t === 'group') {
        return true;
    }
    const ra = a.ranges;
    const rb = b.ranges;
    const aNeg = a.negated === true;
    const bNeg = b.negated === true;
    if (!aNeg && !bNeg) {
        return rangesOverlap(ra, rb);
    }
    if (aNeg && !bNeg) {
        return !rangesCover(ra, rb);
    }
    if (!aNeg && bNeg) {
        return !rangesCover(rb, ra);
    }
    // Оба класса отрицательные: общий код есть, пока объединение исключений
    // не покрывает весь диапазон Unicode.
    return !rangesCover(normalizeRanges([...ra, ...rb]), [[0, MAX_CODE_POINT]]);
}

/**
 * Диапазон кодов символов в другом регистре: для `[a-z]` даёт `[A-Z]` и наоборот.
 * Неоднозначные (многокодовые) преобразования пропускаются — исходный диапазон
 * уже входит в проверку.
 * @param range Исходный диапазон
 * @param upper В верхний регистр
 * @returns Диапазон или null
 */
function mapRangeCase(range: [number, number], upper: boolean): [number, number] | null {
    const loChar = String.fromCodePoint(range[0]);
    const hiChar = String.fromCodePoint(range[1]);
    const lo = upper ? loChar.toUpperCase() : loChar.toLowerCase();
    const hi = upper ? hiChar.toUpperCase() : hiChar.toLowerCase();
    if (lo.length !== 1 || hi.length !== 1) {
        return null;
    }
    let first = lo.codePointAt(0) as number;
    let last = hi.codePointAt(0) as number;
    if (first > last) {
        [first, last] = [last, first];
    }
    return [first, last];
}

/**
 * Расширяет диапазоны вариантами в другом регистре: при флаге `i`
 * `a+` и `A+` — это один и тот же класс.
 * @param ranges Исходные диапазоны
 * @param ignoreCase Учитывать регистр
 * @returns Диапазоны для анализа пересечений
 */
function expandCaseRanges(ranges: [number, number][], ignoreCase: boolean): [number, number][] {
    if (!ignoreCase) {
        return ranges;
    }
    const expanded = [...ranges];
    for (const range of ranges) {
        for (const upper of [true, false]) {
            const mapped = mapRangeCase(range, upper);
            if (mapped && (mapped[0] !== range[0] || mapped[1] !== range[1])) {
                expanded.push(mapped);
            }
        }
    }
    return expanded;
}

/**
 * Атом-класс с учётом регистронезависимого поиска.
 * @param ranges Диапазоны класса (для `negated` — исключённые символы)
 * @param ignoreCase Учитывать регистр
 * @param negated Класс отрицательный (`[^...]`, `\S` и т.п.)
 * @returns Атом класса
 */
function classAtom(
    ranges: [number, number][],
    ignoreCase: boolean,
    negated: boolean = false,
): TPatternAtom {
    const expanded = ignoreCase ? expandCaseRanges(ranges, ignoreCase) : ranges;
    const normalized = expanded.length <= 1 ? expanded : normalizeRanges(expanded);
    return negated
        ? { t: 'class', ranges: normalized, negated: true }
        : { t: 'class', ranges: normalized };
}

/**
 * Якорные escape-последовательности: совпадают с пустой строкой, не потребляют символы.
 * В JavaScript это только `\b` и `\B`: `\A`, `\Z`, `\z`, `\G` — identity-escape
 * (обычные литералы) и разбираются ниже как символьный класс.
 */
const ZERO_WIDTH_ESCAPES = new Set(['b', 'B']);

/** Управляющие литералы JavaScript-регулярок: `\n`, `\t` и т.п. — один кодпоинт. */
const CONTROL_ESCAPES: Readonly<Record<string, number>> = {
    t: 0x09,
    n: 0x0a,
    v: 0x0b,
    f: 0x0c,
    r: 0x0d,
};

/**
 * Декодирует `\xNN`, `\uNNNN` и `\u{...}` в кодпоинт.
 * @param pattern Разбираемый паттерн
 * @param i Индекс обратного слэша
 * @returns Кодпоинт и позиция после escape либо null, если escape не разобран
 */
function decodeHexEscape(pattern: string, i: number): { code: number; next: number } | null {
    const hex = (start: number, length: number): { code: number; next: number } | null => {
        const text = pattern.slice(start, start + length);
        if (text.length !== length || !/^[0-9a-fA-F]+$/.test(text)) {
            return null;
        }
        const code = parseInt(text, 16);
        return code <= 0x10ffff ? { code, next: start + length } : null;
    };
    if (pattern[i + 1] === 'x') {
        return hex(i + 2, 2);
    }
    if (pattern[i + 1] !== 'u') {
        return null;
    }
    if (pattern[i + 2] === '{') {
        const close = pattern.indexOf('}', i + 3);
        if (close === -1) {
            return null;
        }
        const text = pattern.slice(i + 3, close);
        if (!/^[0-9a-fA-F]{1,6}$/.test(text)) {
            return null;
        }
        const code = parseInt(text, 16);
        return code <= 0x10ffff ? { code, next: close + 1 } : null;
    }
    return hex(i + 2, 4);
}

/**
 * Разбирает backreference: `\1`–`\9` и `\k<name>`.
 * @param pattern Разбираемый паттерн
 * @param i Позиция обратного слэша
 * @param ignoreCase Учитывать флаг `i`
 * @returns Атом backreference, литерал `k` или `undefined`, если это не backreference
 */
function parseBackreferenceEscape(
    pattern: string,
    i: number,
    ignoreCase: boolean,
): TParsedAtom | null | undefined {
    const esc = pattern[i + 1];
    if (/[1-9]/.test(esc ?? '')) {
        // Backreference \1..\9 — повтор ранее захваченной группы: амбивалентная
        // длина, источник катастрофического бэктрекинга в лестницах
        // ((a+)[^]*\1z). Как атом с консервативным классом «всё».
        return {
            atom: { t: 'group', body: '' },
            next: i + 2,
            isBackreference: true,
        };
    }
    if (esc !== 'k') {
        return undefined;
    }
    // \k<name> — именованная backreference с амбивалентной длиной, как \1.
    if (pattern[i + 2] === '<') {
        const close = pattern.indexOf('>', i + 3);
        if (close > i + 3) {
            return {
                atom: { t: 'group', body: '' },
                next: close + 1,
                isBackreference: true,
            };
        }
    }
    // В не-unicode режиме \k без валидного имени — литерал k.
    return { atom: classAtom([[0x6b, 0x6b]], ignoreCase), next: i + 2 };
}

/**
 * Разбирает escape с одним кодпоинтом: `\cX`, `\0`, `\xNN`, `\uNNNN`, `\n` и т.п.
 * @param pattern Разбираемый паттерн
 * @param i Позиция обратного слэша
 * @param esc Символ после обратного слэша
 * @param ignoreCase Учитывать флаг `i`
 * @returns Атом или `undefined`, если escape не из этой группы
 */
function parseCodeEscape(
    pattern: string,
    i: number,
    esc: string,
    ignoreCase: boolean,
): TParsedAtom | undefined {
    if (esc === 'c') {
        // \cA..\cZ — управляющий символ (код буквы по модулю 32), а не «c» + буква.
        const letter = pattern[i + 2];
        if (letter && /[a-zA-Z]/.test(letter)) {
            const code = letter.toUpperCase().charCodeAt(0) % 32;
            return { atom: classAtom([[code, code]], ignoreCase), next: i + 3 };
        }
        // Некорректный \c в не-unicode режиме — консервативно «почти всё».
        return { atom: { t: 'neg' }, next: i + 2 };
    }
    if (esc === '0') {
        // \0 без цифры — NUL; восьмеричные записи \01.. — консервативно «почти всё».
        if (/[0-9]/.test(pattern[i + 2] ?? '')) {
            let next = i + 2;
            while (next < pattern.length && next < i + 5 && /[0-7]/.test(pattern[next] ?? '')) {
                next++;
            }
            return { atom: { t: 'neg' }, next };
        }
        return { atom: classAtom([[0, 0]], ignoreCase), next: i + 2 };
    }
    const decoded = decodeHexEscape(pattern, i);
    if (decoded) {
        // \x41 и \u0041 — литерал «A»: без декодирования соседство с классом
        // проверялось бы по буквам «x»/«u» и опасный шаблон проходил бы.
        return {
            atom: classAtom([[decoded.code, decoded.code]], ignoreCase),
            next: decoded.next,
        };
    }
    const control = CONTROL_ESCAPES[esc];
    if (control !== undefined) {
        // \n, \t, \r, \f, \v — управляющий символ, а не буква n/t/r/f/v.
        return { atom: classAtom([[control, control]], ignoreCase), next: i + 2 };
    }
    return undefined;
}

/** Классы `\w`/`\d`/`\s` как диапазоны. */
const CLASS_RANGE_ESCAPES: Readonly<Record<string, [number, number][]>> = {
    w: ATOM_WORD,
    d: ATOM_DIGIT,
    s: ATOM_SPACE,
};
/** Негативные классы `\W`/`\D`/`\S` — дополнение к диапазонам одноимённых классов. */
const CLASS_NEG_RANGE_ESCAPES: Readonly<Record<string, [number, number][]>> = {
    W: ATOM_WORD,
    D: ATOM_DIGIT,
    S: ATOM_SPACE,
};
/** Юникодные свойства `\p`/`\P` — непрозрачный `neg`-класс. */
const UNICODE_PROPERTY_ESCAPES = new Set(['p', 'P']);

/** Точка `.` без флага `s` не совпадает с переводами строк. */
const DOT_EXCLUDED_RANGES: [number, number][] = [
    [0x0a, 0x0a],
    [0x0d, 0x0d],
    [0x2028, 0x2029],
];

/**
 * Разбирает escape-последовательность в позиции i (`\` — pattern[i]).
 * Возвращает атом и индекс следующего символа; null — только для zero-width
 * якорей (`\b`, `\B`). Остальные «якорные» записи (`\A`, `\Z`, `\z`, `\G`)
 * в JavaScript без флага `u` — обычные литералы.
 */
function parseEscapeAtom(pattern: string, i: number, ignoreCase: boolean): TParsedAtom | null {
    const esc = pattern[i + 1];
    if (esc === undefined) {
        return null;
    }
    const backreference = parseBackreferenceEscape(pattern, i, ignoreCase);
    if (backreference !== undefined) {
        return backreference;
    }
    const codeEscape = parseCodeEscape(pattern, i, esc, ignoreCase);
    if (codeEscape !== undefined) {
        return codeEscape;
    }
    if (ZERO_WIDTH_ESCAPES.has(esc)) {
        // \b, \B — единственные якоря нулевой ширины среди escape.
        return null;
    }
    const classRanges = CLASS_RANGE_ESCAPES[esc];
    if (classRanges) {
        return { atom: classAtom(classRanges, ignoreCase), next: i + 2 };
    }
    const negClassRanges = CLASS_NEG_RANGE_ESCAPES[esc];
    if (negClassRanges) {
        return { atom: classAtom(negClassRanges, ignoreCase, true), next: i + 2 };
    }
    if (UNICODE_PROPERTY_ESCAPES.has(esc)) {
        // \p{L}/\P{L} — класс юникодных свойств; консервативно непрозрачный.
        return { atom: { t: 'neg' }, next: skipUnicodeProperty(pattern, i + 2) };
    }
    // Экранированный литерал: \. \! \\, а также \A/\Z/\z/\G в не-unicode режиме
    const code = esc.codePointAt(0) as number;
    return { atom: classAtom([[code, code]], ignoreCase), next: i + 2 };
}

/**
 * Разбирает атом, начиная с позиции i, и возвращает его вместе с индексом
 * следующего символа; null — если в позиции i не атом. Для группы `(...)`
 * дополнительно возвращается её тело (innerBody) для рекурсивного анализа.
 * @param pattern Разбираемый паттерн
 * @param i Позиция начала атома
 * @param flags Учитываемые флаги выражения
 * @returns Атом и индекс следующего символа либо null
 */
function parseAtom(pattern: string, i: number, flags: IRegexScanFlags): TParsedAtom | null {
    // charAt за пределами строки даёт '', все проверки ниже устойчивы к этому
    // (noUncheckedIndexedAccess: индексный доступ к строке даёт undefined).
    const ch = pattern.charAt(i);
    if (ch === '\\') {
        return parseEscapeAtom(pattern, i, flags.ignoreCase);
    }
    if (ch === '[') {
        return parseCharClass(pattern, i, flags.ignoreCase);
    }
    if (ch === '(') {
        // Группа — потребляющий «атом» с непрозрачным телом: консервативно
        // пересекается со всем. Тело анализируется отдельно: рекурсией в
        // hasSequentialQuantifierChain (лестница внутри `(?:a*a*)` невидима
        // иначе) и hasDangerousQuantifiedGroup (квантифицированная группа).
        const close = skipGroup(pattern, i);
        return {
            atom: { t: 'group', body: pattern.slice(i, close) },
            next: close,
            innerBody: pattern.slice(i + 1, close - 1),
        };
    }
    if (ch === '.') {
        // Точка с флагом `s` совпадает с любым символом; без `s` — с любым,
        // кроме переводов строк, поэтому это отрицательный класс.
        return {
            atom: flags.dotAll
                ? classAtom([], flags.ignoreCase, true)
                : classAtom(DOT_EXCLUDED_RANGES, flags.ignoreCase, true),
            next: i + 1,
        };
    }
    if (
        ch === ')' ||
        ch === '|' ||
        ch === '{' ||
        ch === '*' ||
        ch === '+' ||
        ch === '?' ||
        ch === '^' ||
        ch === '$'
    ) {
        return null;
    }
    // Пробельный символ — обычный литерал регулярки (` + +` — цепочка пробелов);
    // исключать его из атомов нельзя.
    const code = ch.codePointAt(0) ?? 0;
    return { atom: classAtom([[code, code]], flags.ignoreCase), next: i + 1 };
}

/**
 * Пропускает `\p{...}` / `\P{...}` от позиции i (сразу после буквы p/P).
 */
function skipUnicodeProperty(pattern: string, i: number): number {
    if (pattern[i] !== '{') {
        return i;
    }
    const close = pattern.indexOf('}', i);
    return close === -1 ? pattern.length : close + 1;
}

/**
 * Пропускает группу от `(` до парной `)` с учётом вложенности и экранирования.
 */
function skipGroup(pattern: string, start: number): number {
    let depth = 0;
    for (let k = start; k < pattern.length; k++) {
        if (pattern[k] === '\\') {
            k++;
            continue;
        }
        if (pattern[k] === '(') {
            depth++;
        } else if (pattern[k] === ')') {
            depth--;
            if (depth === 0) {
                return k + 1;
            }
        }
    }
    return pattern.length;
}

/**
 * Кодпоинт символа; '' (за пределами строки) сворачивается к 0.
 */
function charCode(ch: string): number {
    return ch.codePointAt(0) ?? 0;
}

/**
 * Результат разбора одного элемента символьного класса.
 * `neg` — непрозрачный escape (`\p{...}`, некорректный `\c`): класс
 * консервативно считается пересекающимся со всем. `negated` — известный
 * отрицательный класс (`\W`, `\D`, `\S`) с набором исключённых диапазонов.
 */
type TClassUnit =
    | { kind: 'code'; code: number; next: number }
    | { kind: 'ranges'; ranges: [number, number][]; next: number }
    | { kind: 'negated'; ranges: [number, number][]; next: number }
    | { kind: 'neg'; next: number };

/**
 * Классы и юникодные свойства внутри `[...]`: диапазоны, отрицательный класс
 * или консервативный `neg`.
 * @param pattern Разбираемый паттерн
 * @param i Позиция обратного слэша
 * @param esc Символ после обратного слэша
 * @returns Элемент класса или `undefined`
 */
function decodeClassEscapeKind(pattern: string, i: number, esc: string): TClassUnit | undefined {
    const ranges = CLASS_RANGE_ESCAPES[esc];
    if (ranges) {
        return { kind: 'ranges', ranges, next: i + 2 };
    }
    const negRanges = CLASS_NEG_RANGE_ESCAPES[esc];
    if (negRanges) {
        return { kind: 'negated', ranges: negRanges, next: i + 2 };
    }
    if (UNICODE_PROPERTY_ESCAPES.has(esc)) {
        return { kind: 'neg', next: skipUnicodeProperty(pattern, i + 2) };
    }
    return undefined;
}

/**
 * Управляющие escape внутри `[...]`: `\cX`, `\0` и `\b` (backspace).
 * @param pattern Разбираемый паттерн
 * @param i Позиция обратного слэша
 * @param esc Символ после обратного слэша
 * @returns Элемент класса или `undefined`
 */
function decodeClassControlEscape(pattern: string, i: number, esc: string): TClassUnit | undefined {
    if (esc === 'c') {
        const letter = pattern.charAt(i + 2);
        if (letter && /[a-zA-Z]/.test(letter)) {
            return {
                kind: 'code',
                code: letter.toUpperCase().charCodeAt(0) % 32,
                next: i + 3,
            };
        }
        return { kind: 'neg', next: i + 2 };
    }
    if (esc === '0') {
        // \0 без цифры — NUL; восьмеричные записи \01.. — консервативно «почти всё».
        if (/[0-9]/.test(pattern.charAt(i + 2))) {
            let next = i + 2;
            while (next < pattern.length && next < i + 5 && /[0-7]/.test(pattern.charAt(next))) {
                next++;
            }
            return { kind: 'neg', next };
        }
        return { kind: 'code', code: 0, next: i + 2 };
    }
    if (esc === 'b') {
        // Внутри класса \b — backspace (0x08), а не граница слова.
        return { kind: 'code', code: 0x08, next: i + 2 };
    }
    return undefined;
}

/**
 * Декодирует один элемент внутри `[...]`: символ или escape-последовательность.
 * Управляющие и hex-escape (`\n`, `\x0a`, `\cJ`, `\0`) дают один код — иначе
 * `[\n]` и `[\x0a]` считались бы разными классами при идентичном матчинге.
 * @param pattern Разбираемый паттерн
 * @param i Позиция в классе
 * @returns Элемент класса и позиция после него
 */
function decodeClassUnit(pattern: string, i: number): TClassUnit | null {
    const ch = pattern.charAt(i);
    if (ch === '') {
        return null;
    }
    if (ch !== '\\') {
        const code = pattern.codePointAt(i) ?? 0;
        return { kind: 'code', code, next: i + (code > 0xffff ? 2 : 1) };
    }
    const esc = pattern.charAt(i + 1);
    if (esc === '') {
        return null;
    }
    const kind = decodeClassEscapeKind(pattern, i, esc);
    if (kind) {
        return kind;
    }
    const controlUnit = decodeClassControlEscape(pattern, i, esc);
    if (controlUnit) {
        return controlUnit;
    }
    const decoded = decodeHexEscape(pattern, i);
    if (decoded) {
        return { kind: 'code', code: decoded.code, next: decoded.next };
    }
    const control = CONTROL_ESCAPES[esc];
    if (control !== undefined) {
        return { kind: 'code', code: control, next: i + 2 };
    }
    return { kind: 'code', code: charCode(esc), next: i + 2 };
}

/**
 * Разбирает символьный класс `[a-z\d]` (включая `[^...]`) в набор диапазонов.
 * Отрицательные элементы внутри (`[\S\s]`) сводятся к одному дополнению:
 * объединение `¬E1 ∪ ¬E2 ∪ P = ¬((E1 ∩ E2) \ P)`, затем учитывается внешний `^`.
 * @param pattern Разбираемый паттерн
 * @param start Позиция `[`
 * @param ignoreCase Учитывать флаг `i`
 * @returns Атом класса и позиция после `]`
 */
function parseCharClass(
    pattern: string,
    start: number,
    ignoreCase: boolean,
): { atom: TPatternAtom; next: number } | null {
    let i = start + 1;
    let negated = false;
    if (pattern[i] === '^') {
        negated = true;
        i++;
    }
    const positives: [number, number][] = [];
    let excluded: [number, number][] | null = null;
    while (i < pattern.length && pattern.charAt(i) !== ']') {
        const left = decodeClassUnit(pattern, i);
        if (!left) {
            return null;
        }
        if (left.kind === 'neg') {
            return { atom: { t: 'neg' }, next: endOfClass(pattern, left.next) };
        }
        if (left.kind === 'negated') {
            const ranges = normalizeRanges(left.ranges);
            excluded = excluded === null ? ranges : rangesIntersect(excluded, ranges);
            i = left.next;
            continue;
        }
        if (left.kind === 'ranges') {
            positives.push(...left.ranges);
            i = left.next;
            continue;
        }
        // Диапазон a-z, включая экранированные концы: [\x61-\x7a] === [a-z].
        const nextChar = pattern.charAt(left.next);
        const afterDash = pattern.charAt(left.next + 1);
        if (nextChar === '-' && afterDash !== ']' && afterDash !== '') {
            const right = decodeClassUnit(pattern, left.next + 1);
            if (!right) {
                return null;
            }
            if (right.kind !== 'code') {
                // [a-\d] и подобные: конец диапазона — класс, весь класс непрозрачен.
                return { atom: { t: 'neg' }, next: endOfClass(pattern, right.next) };
            }
            positives.push([left.code, right.code]);
            i = right.next;
            continue;
        }
        positives.push([left.code, left.code]);
        i = left.next;
    }
    if (pattern[i] !== ']') {
        return null; // некорректный класс — ранний new RegExp всё равно выбросит ошибку
    }
    const positiveRanges = normalizeRanges(expandCaseRanges(positives, ignoreCase));
    if (excluded === null) {
        // Диапазоны уже с учётом регистра: classAtom не расширяет их повторно.
        return { atom: classAtom(positiveRanges, false, negated), next: i + 1 };
    }
    const remaining = rangesSubtract(excluded, positiveRanges);
    // Внешний `^` снимает отрицание: получается положительное множество remaining.
    return { atom: classAtom(remaining, false, !negated), next: i + 1 };
}

/**
 * Находит закрывающую `]` класса (для negated-эскейпов внутри).
 */
function endOfClass(pattern: string, from: number): number {
    let i = from;
    while (i < pattern.length) {
        if (pattern[i] === '\\') {
            i += 2;
            continue;
        }
        if (pattern[i] === ']') {
            return i + 1;
        }
        i++;
    }
    return pattern.length;
}

/**
 * Результат анализа фрагмента паттерна на квантификаторные лестницы.
 *
 * `dangerous` — лестница найдена где-то внутри фрагмента.
 * `tailRun` — длина цепочки неограниченно квантифицированных атомов в самом
 * КОНЦЕ фрагмента: она «склеивается» с атомами после фрагмента. Для тела
 * группы `(?:a*a*)` tailRun=2, и внешний хвост `c` превращает пару в опасную
 * цепочку — без этого связывания `(?:a*a*)c` проходил проверку.
 */
interface IChainScan {
    dangerous: boolean;
    tailRun: number;
    tailAtom: TPatternAtom | null;
    /**
     * В хвостовой цепочке есть неограниченный повтор. Только такая цепочка
     * масштабируется вместе с длиной входа: цепочка из `{1,2}`-интервалов
     * потребляет фиксированное число символов и перебора не даёт.
     */
    tailHasUnbounded: boolean;
}

/**
 * Признак прочитанного после атома квантификатора.
 */
interface IQuantifierInfo {
    /**
     * Квантификатор присутствует (включая `?` и `{n,m}`).
     */
    isQuantified: boolean;
    /**
     * Квантификатор без верхней границы: `+`, `*`, `{n,}`.
     */
    isUnbounded: boolean;
    /**
     * Минимальное число повторов: 0 у `*`/`?`/`{0,m}` (атом может совпасть
     * с пустой строкой), 1 у `+` и n у `{n,...}`.
     */
    min: number;
    /**
     * Индекс первого символа ПОСЛЕ квантификатора.
     */
    next: number;
}

/**
 * Читает квантификатор после атома в позиции i: `+`, `*`, `?` (в т.ч. ленивые
 * `+?`/`*?`/`??`) и интервальный `{n}`/`{n,}`/`{n,m}`. Если квантификатора нет —
 * isQuantified=false, next=i.
 */
function readQuantifier(pattern: string, i: number): IQuantifierInfo {
    if (i >= pattern.length) {
        return { isQuantified: false, isUnbounded: false, min: 0, next: i };
    }
    const q = pattern[i];
    if (q === '+') {
        const lazy = pattern[i + 1] === '?' ? 1 : 0;
        return { isQuantified: true, isUnbounded: true, min: 1, next: i + 1 + lazy };
    }
    if (q === '*') {
        const lazy = pattern[i + 1] === '?' ? 1 : 0;
        return { isQuantified: true, isUnbounded: true, min: 0, next: i + 1 + lazy };
    }
    if (q === '?') {
        const lazy = pattern[i + 1] === '?' ? 1 : 0;
        return { isQuantified: true, isUnbounded: false, min: 0, next: i + 1 + lazy };
    }
    if (q === '{') {
        const close = skipInterval(pattern, i);
        if (close === i) {
            return { isQuantified: false, isUnbounded: false, min: 0, next: i };
        }
        // {n,} без верхней границы — неограниченный; {n}/{n,m} — ограниченные.
        // Единственная форма, где перед закрывающей `}` стоит запятая — {n,}
        const isUnbounded = pattern[close - 2] === ',' && pattern[close - 1] === '}';
        const min = Number(pattern.slice(i + 1).split(/[},]/, 1)[0]) || 0;
        return { isQuantified: true, isUnbounded, min, next: close };
    }
    return { isQuantified: false, isUnbounded: false, min: 0, next: i };
}

/**
 * Проверяет, что позиция i — якорь конца строки `$`.
 */
function isEndTextAnchor(pattern: string, i: number): boolean {
    return pattern[i] === '$';
}

/**
 * Закреплено ли начало каждого верхнеуровневого варианта `^`. В режиме `m`
 * `^` совпадает и с началами строк, поэтому якорем старта не считается.
 * @param pattern Паттерн
 * @param multiline Установлен ли флаг `m`
 * @returns true, если все варианты начинаются с `^` без флага `m`
 */
function isAnchoredStartPattern(pattern: string, multiline: boolean): boolean {
    if (multiline) {
        return false;
    }
    const branches = splitTopLevelBranches(pattern, 0);
    return (
        branches !== null &&
        branches.length > 0 &&
        branches.every((branch) => branch.startsWith('^'))
    );
}

/**
 * Квантифицированный ли backreference в позиции i.
 *
 * Квантифицированный backreference (`\1+`, `\1{2,}`) опасен и сам по себе,
 * без соседних неограниченных квантификаторов: он перебирает разбиения
 * текста между «сытым» повтором и последующим несовпадением — паттерн
 * `(\w+)z\1{2,}` даёт квадратичный бэктрекинг на длинных входах.
 */
function isQuantifiedBackreference(pattern: string, i: number): boolean {
    const backrefQuant = readQuantifier(pattern, i);
    return backrefQuant.isQuantified && backrefQuant.isUnbounded;
}

/**
 * Приводит атом к точному односимвольному множеству для проверки соседства.
 * Отдаёт обычные и отрицательные классы (`.` и `[^...]` — тоже классы с
 * исключёнными диапазонами). Группы и непрозрачные `neg` точного набора
 * не дают: консервативное «пересекается со всем» здесь дало бы ложные срабатывания.
 * @param atom Проверяемый атом
 * @returns Класс символов или null
 */
function precisePatternAtom(atom: TPatternAtom): TPatternAtom | null {
    return atom.t === 'class' ? atom : null;
}

/** Группа-просмотр вперёд/назад: её тело не потребляет символы. */
function isLookaroundGroup(body: string): boolean {
    return (
        body[0] === '?' &&
        (body[1] === '=' ||
            body[1] === '!' ||
            (body[1] === '<' && (body[2] === '=' || body[2] === '!')))
    );
}

/**
 * Делит тело группы по верхнеуровневым `|`, не трогая классы и вложенные группы.
 * @param body Тело группы
 * @param start Позиция после префикса группы
 * @returns Ветви альтернативы или null, если скобки/класс не закрыты
 */
function splitTopLevelBranches(body: string, start: number): string[] | null {
    const branches: string[] = [];
    let branchStart = start;
    let depth = 0;
    let inClass = false;
    for (let i = start; i <= body.length; i++) {
        const ch = body[i];
        if (ch === '\\') {
            i++;
            continue;
        }
        if (inClass) {
            if (ch === ']') {
                inClass = false;
            }
            continue;
        }
        if (ch === '[') {
            inClass = true;
            continue;
        }
        if (ch === '(') {
            depth++;
            continue;
        }
        if (ch === ')') {
            depth--;
            continue;
        }
        if ((ch === '|' && depth === 0) || i === body.length) {
            branches.push(body.slice(branchStart, i));
            branchStart = i + 1;
        }
    }
    return inClass || depth !== 0 ? null : branches;
}

/** Разбирает ветвь как ровно один литерал или символьный класс. */
function singleCharBranch(branch: string, flags: IRegexScanFlags): TPatternAtom | null {
    if (!branch) {
        return null;
    }
    const parsed = parseAtom(branch, 0, flags);
    if (!parsed || parsed.next !== branch.length) {
        return null;
    }
    return precisePatternAtom(parsed.atom);
}

/**
 * Объединяет классы символов в один атом (включая отрицательные): объединение
 * положительных множеств и дополнений сводится к одному классу или дополнению.
 * @param atoms Классы-альтернативы
 * @returns Объединённый атом или null, если среди элементов есть не-класс
 */
function unionClassAtoms(atoms: readonly TPatternAtom[]): TPatternAtom | null {
    const positives: [number, number][] = [];
    let excluded: [number, number][] | null = null;
    for (const atom of atoms) {
        if (atom.t !== 'class') {
            return null;
        }
        if (atom.negated === true) {
            const ranges = normalizeRanges(atom.ranges);
            excluded = excluded === null ? ranges : rangesIntersect(excluded, ranges);
            continue;
        }
        positives.push(...atom.ranges);
    }
    const positiveRanges = normalizeRanges(positives);
    if (excluded === null) {
        return { t: 'class', ranges: positiveRanges };
    }
    // ¬E ∪ P = ¬(E \ P): сохраняем отрицание даже при пустом остатке (это «всё»).
    return {
        t: 'class',
        ranges: rangesSubtract(excluded, positiveRanges),
        negated: true,
    };
}

/**
 * Разбирает ветвь на последовательность классов, чтобы взять её первый или
 * последний потребляющий символ. Группы и необязательные атомы дают null:
 * граница последовательности в этом случае неоднозначна.
 * @param branch Ветвь без внешних скобок
 * @param flags Учитываемые флаги выражения
 * @param fromStart Взять первый атом (иначе последний)
 * @returns Класс граничного атома или null
 */
function branchBoundaryAtom(
    branch: string,
    flags: IRegexScanFlags,
    fromStart: boolean,
): TPatternAtom | null {
    const atoms: TPatternAtom[] = [];
    let i = 0;
    while (i < branch.length) {
        if (isWordBoundaryAssertion(branch, i)) {
            i += 2;
            continue;
        }
        const ch = branch.charAt(i);
        if (ch === '^' || ch === '$') {
            i++;
            continue;
        }
        const parsed = parseAtom(branch, i, flags);
        if (!parsed) {
            return null;
        }
        const quantStart = parsed.next;
        const quant = readQuantifier(branch, quantStart);
        if (quant.isQuantified && quant.min === 0) {
            return null;
        }
        const precise = precisePatternAtom(parsed.atom);
        if (precise) {
            atoms.push(precise);
        } else if (parsed.innerBody !== undefined && !isLookaroundGroup(parsed.innerBody)) {
            const nested = groupBoundaryAtoms(parsed.innerBody, flags);
            const boundary = nested ? (fromStart ? nested.lead : nested.last) : null;
            if (!boundary) {
                return null;
            }
            atoms.push(boundary);
        } else {
            return null;
        }
        i = quant.next;
    }
    if (atoms.length === 0) {
        return null;
    }
    return fromStart ? (atoms[0] ?? null) : (atoms[atoms.length - 1] ?? null);
}

/**
 * Первый и последний потребляющие атомы ветви (общие для всех альтернатив).
 * @param branch Ветвь без внешних скобок
 * @param flags Учитываемые флаги выражения
 * @returns Пара классов или null
 */
function branchBoundaryAtoms(
    branch: string,
    flags: IRegexScanFlags,
): { lead: TPatternAtom; last: TPatternAtom } | null {
    const lead = branchBoundaryAtom(branch, flags, true);
    const last = branchBoundaryAtom(branch, flags, false);
    return lead && last ? { lead, last } : null;
}

/**
 * Первый и последний потребляющие классы тела группы, общие для всех ветвей.
 * @param body Тело группы без внешних скобок
 * @param flags Учитываемые флаги выражения
 * @returns Пара классов или null, если ветви начинаются/кончаются по-разному
 */
function groupBoundaryAtoms(
    body: string,
    flags: IRegexScanFlags,
): { lead: TPatternAtom; last: TPatternAtom } | null {
    if (isLookaroundGroup(body)) {
        return null;
    }
    const branches = splitTopLevelBranches(body, skipGroupPrefix(body));
    if (!branches) {
        return null;
    }
    const leads: TPatternAtom[] = [];
    const lasts: TPatternAtom[] = [];
    for (const branch of branches) {
        const boundary = branchBoundaryAtoms(branch, flags);
        if (!boundary) {
            return null;
        }
        leads.push(boundary.lead);
        lasts.push(boundary.last);
    }
    if (leads.length === 0) {
        return null;
    }
    const lead = leads.length === 1 ? (leads[0] ?? null) : unionClassAtoms(leads);
    const last = lasts.length === 1 ? (lasts[0] ?? null) : unionClassAtoms(lasts);
    return lead && last ? { lead, last } : null;
}

/**
 * Набор символов тела группы, если тело — один литерал/класс или их простая
 * альтернатива. Нужен для детекта `(a)*a(a)*`: без него группа непрозрачна
 * и повтор вокруг литерала не виден.
 * @param body Тело группы без внешних скобок
 * @param flags Учитываемые флаги выражения
 * @returns Класс символов или null, если тело сложнее одного атома
 */
function groupSingleCharAtom(body: string, flags: IRegexScanFlags): TPatternAtom | null {
    if (isLookaroundGroup(body)) {
        return null;
    }
    const branches = splitTopLevelBranches(body, skipGroupPrefix(body));
    if (!branches) {
        return null;
    }
    const atoms: TPatternAtom[] = [];
    for (const branch of branches) {
        const atom = singleCharBranch(branch, flags);
        if (!atom) {
            return null;
        }
        atoms.push(atom);
    }
    if (atoms.length === 0) {
        return null;
    }
    if (atoms.length === 1) {
        return atoms[0] ?? null;
    }
    return unionClassAtoms(atoms);
}

/**
 * Есть ли в теле группы верхнеуровневая альтернатива. Простая
 * последовательность (`(?:aa)`, `(?:a{2})`) разворачивается в общую цепочку
 * внешнего сканера, чтобы разделитель внутри группы не терялся.
 * @param body Тело группы без внешних скобок
 * @returns true для альтернативы или некорректного тела
 */
function hasTopLevelAlternation(body: string): boolean {
    const branches = splitTopLevelBranches(body, skipGroupPrefix(body));
    return branches === null || branches.length !== 1;
}

/**
 * Сканирует фрагмент паттерна в переданное состояние цепочки. Общая функция
 * для всего паттерна и для тел незаквантифицированных групп без альтернативы:
 * их содержимое семантически является продолжением внешней последовательности.
 * @param pattern Сканируемый паттерн (или тело группы)
 * @param start Позиция начала (после префикса группы)
 * @param depth Текущая глубина вложенности
 * @param flags Учитываемые флаги выражения
 * @param state Накопленное состояние цепочки
 * @returns true, если найдена опасная конструкция
 */
function scanChainInto(
    pattern: string,
    start: number,
    depth: number,
    flags: IRegexScanFlags,
    state: IChainState,
): boolean {
    if (depth > 5) {
        // Реальные команды глубже 5 уровней вложенности не заходят;
        // отдельный лимит вложенности есть в isRegexLikelySafe.
        return false;
    }
    let i = start;
    while (i < pattern.length) {
        // \b и \B — единственные zero-width escape в JS: символ не потребляют,
        // поэтому цепочку не рвут. `a+\Ba+a+x` без этого проходил проверку.
        if (isWordBoundaryAssertion(pattern, i)) {
            i += 2;
            continue;
        }
        const parsed = parseAtom(pattern, i, flags);
        if (!parsed) {
            // Якорь конца строки детонирует цепочку с неограниченным повтором:
            // `a+a+$` и `\w+\w+\w+$` перебирают все разбиения до конца текста.
            if (hasUnsafeChain(state) && isEndTextAnchor(pattern, i)) {
                return true;
            }
            // Не атом: квантификатор без атома, якорь, `|`, `)`. Альтернатива
            // и границы группы принуждают точку разбиения — цепочка рвётся.
            i++;
            resetChain(state);
            continue;
        }
        i = parsed.next;
        if (isDangerousBackreference(parsed, pattern, i, state)) {
            return true;
        }
        if (parsed.innerBody !== undefined && !isLookaroundGroup(parsed.innerBody)) {
            const quant = readQuantifier(pattern, i);
            if (!quant.isQuantified && !hasTopLevelAlternation(parsed.innerBody)) {
                const bodyStart = skipGroupPrefix(parsed.innerBody);
                if (scanChainInto(parsed.innerBody, bodyStart, depth + 1, flags, state)) {
                    return true;
                }
                continue;
            }
        }
        const nested = nestedGroupContext(parsed, depth, flags);
        if (nested.dangerous) {
            return true;
        }
        const context = nested.context;
        if (!context) {
            // Группа-просмотр нулевой ширины: внешнюю цепочку не рвёт и не меняет.
            continue;
        }
        const step = stepChainAtom(pattern, i, state, context);
        i = step.next;
        if (step.dangerous) {
            return true;
        }
    }
    return false;
}

/**
 * Детектит «лестницу» из квантифицированных атомов с пересекающимися классами:
 * `.*.*.*!`, `x+x+y`, `\w*\w*\w*!`, в том числе замаскированную обёрткой в
 * группу: `(?:a*a*)c`, `.*(?:.*.*)!`, `(?:.*)(?:.*)(?:.*)x`, и backref-хвосты
 * `([a-z]+)[^]*\1z` (backreference повторяет группу с амбивалентной длиной
 * и после неограниченного квантификатора принуждает перебор разбиений).
 *
 * Соседние квантификаторы по пересекающимся классам без разделителя между ними
 * дают перебор всех разбиений строки: на неудачном входе это блокировка
 * event loop на минуты. При этом:
 * - цепочка из 2+ без хвоста и без якоря конца строки не блокирует поток:
 *   V8 завершает early-exit (`.*.*.*` — 0 мс), поэтому опасность фиксируется
 *   только при хвосте или конце-строчном якоре `$` (`a+a+$`,
 *   `\w+\w+\w+$`);
 * - цепочка с непересекающимися классами (`[a-z]+[0-9]+x`) безопасна — точки
 *   разбиения принуждены литералами;
 * - фиксированные интервалы (`{n}`, `?`) цепочку рвут: они потребляют
 *   ограниченное число символов. Переменный `{n,m}` (m > n) участвует в цепочке
 *   только рядом с неограниченным повтором — сам по себе он не масштабируется
 *   с длиной входа;
 * - «повтор — литерал — повтор» (`(a)*a(a)*`) опасен, даже если литерал не
 *   квантифицирован: он тоже входит в класс обоих повторов и даёт лишние
 *   точки разбиения.
 * @param pattern Паттерн
 * @param depth Текущая глубина рекурсии
 * @param flags Учитываемые флаги выражения
 * @returns Результат анализа цепочки
 */
function scanQuantifierChain(pattern: string, depth: number, flags: IRegexScanFlags): IChainScan {
    if (depth > 5) {
        return { dangerous: false, tailRun: 0, tailAtom: null, tailHasUnbounded: false };
    }
    const state: IChainState = {
        branches: [],
        gapLiteral: null,
    };
    if (scanChainInto(pattern, 0, depth, flags, state)) {
        return dangerousChain();
    }
    const tail = bestBranch(state.branches);
    return {
        dangerous: false,
        tailRun: tail?.run ?? 0,
        tailAtom: tail?.atom ?? null,
        tailHasUnbounded: tail?.hasUnbounded ?? false,
    };
}

/**
 * Стоит ли в позиции граница слова `\b` или `\B` (единственные zero-width
 * escape, которые поддерживает JavaScript).
 * @param pattern Паттерн
 * @param i Позиция обратного слэша
 * @returns true для `\b`/`\B`
 */
function isWordBoundaryAssertion(pattern: string, i: number): boolean {
    if (pattern[i] !== '\\') {
        return false;
    }
    const esc = pattern[i + 1];
    return esc === 'b' || esc === 'B';
}

/**
 * Опасен ли backreference: после цепочки повторов или сам по себе квантифицированный.
 * @param parsed Разобранный атом
 * @param pattern Паттерн
 * @param i Позиция после атома
 * @param state Состояние цепочки
 * @returns true, если backreference опасен
 */
function isDangerousBackreference(
    parsed: TParsedAtom,
    pattern: string,
    i: number,
    state: IChainState,
): boolean {
    return (
        parsed.isBackreference === true &&
        (state.branches.length >= 1 || isQuantifiedBackreference(pattern, i))
    );
}

/**
 * Обрабатывает очередной атом паттерна: квантифицированный или обычный.
 * @param pattern Паттерн
 * @param quantStart Позиция квантификатора/атома
 * @param state Состояние цепочки
 * @param context Атом и хвост его группы
 * @returns Признак опасности и следующая позиция
 */
function stepChainAtom(
    pattern: string,
    quantStart: number,
    state: IChainState,
    context: IAtomContext,
): { dangerous: boolean; next: number } {
    const quant = readQuantifier(pattern, quantStart);
    const dangerous = quant.isQuantified
        ? consumeQuantifiedAtom(state, context, quant, getIntervalBounds(pattern, quantStart))
        : consumePlainAtom(state, context);
    return { dangerous, next: quant.next };
}

/**
 * Разбирает вложенную цепочку группы атома. Для lookaround тело проверяется
 * отдельно, но не склеивается с внешней цепочкой (context = null).
 * @param parsed Разобранный атом
 * @param depth Текущая глубина рекурсии
 * @param flags Учитываемые флаги выражения
 * @returns Признак опасности и контекст атома (null — группа нулевой ширины)
 */
function nestedGroupContext(
    parsed: TParsedAtom,
    depth: number,
    flags: IRegexScanFlags,
): { dangerous: boolean; context: IAtomContext | null } {
    if (parsed.innerBody === undefined) {
        return {
            dangerous: false,
            context: {
                atom: parsed.atom,
                preciseAtom: precisePatternAtom(parsed.atom),
                groupTailRun: 0,
                groupTailAtom: null,
                groupTailHasUnbounded: false,
                groupNullable: false,
            },
        };
    }
    if (isLookaroundGroup(parsed.innerBody)) {
        const innerStart = parsed.innerBody.startsWith('?<') ? 3 : 2;
        const inner = scanQuantifierChain(parsed.innerBody.slice(innerStart), depth + 1, flags);
        // Конец тела lookbehind — фиксированная граница, как якорь конца строки:
        // цепочка повторов перед ней перебирает разбиения.
        const lookbehindTail =
            parsed.innerBody[1] === '<' && inner.tailRun >= 2 && inner.tailHasUnbounded;
        return { dangerous: inner.dangerous || lookbehindTail, context: null };
    }
    const bodyStart = skipGroupPrefix(parsed.innerBody);
    const inner = scanQuantifierChain(parsed.innerBody.slice(bodyStart), depth + 1, flags);
    if (inner.dangerous) {
        return { dangerous: true, context: null };
    }
    const boundaries = groupBoundaryAtoms(parsed.innerBody, flags);
    return {
        dangerous: false,
        context: {
            atom: parsed.atom,
            preciseAtom: groupSingleCharAtom(parsed.innerBody, flags),
            groupLeadAtom: boundaries?.lead ?? null,
            groupLastAtom: boundaries?.last ?? null,
            groupTailRun: inner.tailRun,
            groupTailAtom: inner.tailAtom,
            groupTailHasUnbounded: inner.tailHasUnbounded,
            groupNullable: isNullableFragment(parsed.innerBody.slice(bodyStart), flags),
        },
    };
}

/**
 * Может ли фрагмент регулярки совпасть с пустой строкой: все его элементы
 * необязательны, нулевой ширины или являются вложенной nullable-группой.
 * @param fragment Фрагмент без внешних скобок
 * @param flags Учитываемые флаги выражения
 * @returns true, если пустое совпадение возможно
 */
function isNullableFragment(fragment: string, flags: IRegexScanFlags): boolean {
    const branches = splitTopLevelBranches(fragment, 0);
    return branches !== null && branches.some((branch) => isNullableSequence(branch, flags));
}

/**
 * Проверяет одну ветвь альтернативы на возможность пустого совпадения.
 * @param sequence Ветвь без внешних скобок
 * @param flags Учитываемые флаги выражения
 * @returns true, если вся ветвь может совпасть с пустой строкой
 */
function isNullableSequence(sequence: string, flags: IRegexScanFlags): boolean {
    let i = 0;
    while (i < sequence.length) {
        // \b и \B — zero-width escape: пустое совпадение возможно, символ не нужен.
        if (isWordBoundaryAssertion(sequence, i)) {
            i += 2;
            continue;
        }
        const ch = sequence.charAt(i);
        if (ch === '^' || ch === '$') {
            i++;
            continue;
        }
        const parsed = parseAtom(sequence, i, flags);
        if (!parsed) {
            return false;
        }
        i = parsed.next;
        const quant = readQuantifier(sequence, i);
        if (quant.isQuantified) {
            i = quant.next;
        }
        if (quant.isQuantified && quant.min === 0) {
            continue;
        }
        if (parsed.innerBody !== undefined) {
            if (isLookaroundGroup(parsed.innerBody)) {
                continue;
            }
            const bodyStart = skipGroupPrefix(parsed.innerBody);
            if (isNullableFragment(parsed.innerBody.slice(bodyStart), flags)) {
                continue;
            }
        }
        return false;
    }
    return true;
}

/** Одна активная ветвь цепочки: последний атом, длина цепочки и признак бесконечности. */
interface IChainBranch {
    atom: TPatternAtom;
    preciseAtom: TPatternAtom | null;
    run: number;
    hasUnbounded: boolean;
}

/** Накопительное состояние разбора цепочки квантификаторов. */
interface IChainState {
    /**
     * Активные ветви. Необязательные атомы (`?`, `*`, `{0,m}`) могут совпасть
     * с пустой строкой, поэтому не рвут предыдущие ветви, а добавляют свою;
     * обязательный квантифицированный атом заменяет ветви одной новой.
     */
    branches: IChainBranch[];
    gapLiteral: TPatternAtom | null;
}

/** Разобранный атом и хвост его группы, общий для обработчиков цепочки. */
interface IAtomContext {
    atom: TPatternAtom;
    preciseAtom: TPatternAtom | null;
    /** Класс первого потребляемого символа группы (для пересечения с прошлым повтором). */
    groupLeadAtom?: TPatternAtom | null;
    /** Класс последнего потребляемого символа группы (для пересечения со следующим). */
    groupLastAtom?: TPatternAtom | null;
    groupTailRun: number;
    groupTailAtom: TPatternAtom | null;
    groupTailHasUnbounded: boolean;
    /** Группа может совпасть с пустой строкой (`(?:b?)`, `(?:b*)`). */
    groupNullable: boolean;
}

/** Результат «цепочка опасна»: единая форма для всех ранних выходов. */
function dangerousChain(): IChainScan {
    return { dangerous: true, tailRun: 0, tailAtom: null, tailHasUnbounded: false };
}

/**
 * Самая длинная ветвь цепочки (при равенстве — с неограниченным повтором):
 * она продолжается за пределы фрагмента/группы.
 * @param branches Ветви цепочки
 * @returns Ветвь или null
 */
function bestBranch(branches: readonly IChainBranch[]): IChainBranch | null {
    let best: IChainBranch | null = null;
    for (const branch of branches) {
        if (
            !best ||
            branch.run > best.run ||
            (branch.run === best.run && branch.hasUnbounded && !best.hasUnbounded)
        ) {
            best = branch;
        }
    }
    return best;
}

/**
 * Есть ли в цепочке опасная пара повторов (две единицы и неограниченный повтор).
 * @param state Состояние цепочки
 * @returns true для опасной цепочки
 */
function hasUnsafeChain(state: IChainState): boolean {
    return state.branches.some((branch) => branch.run >= 2 && branch.hasUnbounded);
}

/** Сбрасывает цепочку; gap сохраняется, если литерал остаётся разделителем. */
function resetChain(state: IChainState, gap: TPatternAtom | null = null): void {
    state.branches = [];
    state.gapLiteral = gap;
}

/**
 * Обрабатывает квантифицированный атом.
 * @param state Накопленное состояние цепочки
 * @param context Атом и хвост его группы
 * @param quant Прочитанный квантификатор
 * @param bounds Границы интервала или null
 * @returns true, если найдена опасная конструкция
 */
function consumeQuantifiedAtom(
    state: IChainState,
    context: IAtomContext,
    quant: IQuantifierInfo,
    bounds: { min: number; max: number } | null,
): boolean {
    const isVariableInterval = bounds !== null && bounds.max > bounds.min && bounds.max >= 2;
    if (!quant.isUnbounded && !isVariableInterval) {
        if (quant.min === 0) {
            // Необязательный ограниченный атом (`a?`, `a{0,2}`) сам не масштабируется
            // с длиной входа, но может совпасть с пустой строкой — цепочку не рвёт.
            return false;
        }
        // Фиксированный непустой интервал сам не масштабируется с длиной входа,
        // но между перекрывающимися повторами не рвёт разбиение (`a+a{1}a+X`).
        return consumePlainAtom(state, context);
    }
    if (isGapLiteralDanger(state, context, quant)) {
        return true;
    }
    const overlapAtom = context.preciseAtom ?? context.groupLeadAtom ?? context.atom;
    const base = findOverlappingBranch(state.branches, overlapAtom);
    const run = base ? base.run + 1 : 1;
    const hasUnbounded = (base?.hasUnbounded ?? false) || quant.isUnbounded;
    // Ветвь хранит класс последнего потребляемого символа: с ним будет
    // сравниваться начало следующего повтора (у группы оно может отличаться).
    const tailAtom = context.groupLastAtom ?? context.preciseAtom ?? overlapAtom;
    const branch: IChainBranch = {
        atom: tailAtom,
        preciseAtom: tailAtom,
        run,
        hasUnbounded,
    };
    if (quant.min === 0) {
        // Вариант, совпадающий с пустой строкой, не запрещает разбиение по
        // предыдущим ветвям — сохраняем их и добавляем свою.
        state.branches.push(branch);
    } else {
        state.branches = [branch];
    }
    state.gapLiteral = null;
    return false;
}

/**
 * Опасен ли литерал-разделитель между двумя неограниченными повторами:
 * обе стороны претендуют на один и тот же символ.
 * @param state Состояние цепочки
 * @param context Атом и хвост его группы
 * @param quant Прочитанный квантификатор
 * @returns true, если найден перебор разбиений
 */
function isGapLiteralDanger(
    state: IChainState,
    context: IAtomContext,
    quant: IQuantifierInfo,
): boolean {
    const precise = context.preciseAtom ?? context.groupLeadAtom ?? null;
    return (
        state.gapLiteral !== null &&
        quant.isUnbounded &&
        precise !== null &&
        atomsOverlap(state.gapLiteral, precise)
    );
}

/**
 * Ищет самую длинную ветвь цепочки, чей атом пересекается с новым.
 * @param branches Ветви цепочки
 * @param atom Новый атом
 * @returns Ветвь или null
 */
function findOverlappingBranch(
    branches: readonly IChainBranch[],
    atom: TPatternAtom,
): IChainBranch | null {
    let base: IChainBranch | null = null;
    for (const branch of branches) {
        if (
            atomsOverlap(branch.atom, atom) &&
            (!base ||
                branch.run > base.run ||
                (branch.run === base.run && branch.hasUnbounded && !base.hasUnbounded))
        ) {
            base = branch;
        }
    }
    return base;
}

/**
 * Ищет атом-разделитель для обычного атома: последний символ ветви-повтора
 * или продолжение уже идущего разделителя того же класса.
 * @param state Накопленное состояние цепочки
 * @param context Атом и хвост его группы
 * @returns Атом-разделитель или null
 */
function findPlainGap(state: IChainState, context: IAtomContext): TPatternAtom | null {
    const precise = context.preciseAtom ?? context.groupLeadAtom ?? null;
    if (precise === null) {
        return null;
    }
    for (const branch of state.branches) {
        if (
            branch.hasUnbounded &&
            branch.preciseAtom !== null &&
            atomsOverlap(branch.preciseAtom, precise)
        ) {
            return precise;
        }
    }
    // Несколько подряд литералов/фиксированных интервалов одного класса
    // между повторами (`a+aaa+X`) — разбиение не привязано к одному символу.
    return state.gapLiteral !== null && atomsOverlap(state.gapLiteral, precise) ? precise : null;
}

/**
 * Опасен ли повтор внутри группы сразу после литерала-разделителя (`a+a(?:a+)X`).
 * @param state Состояние цепочки
 * @param context Атом и хвост его группы
 * @returns true, если найден перебор разбиений
 */
function isGroupTailGapDanger(state: IChainState, context: IAtomContext): boolean {
    return (
        state.gapLiteral !== null &&
        context.groupTailHasUnbounded &&
        context.groupTailAtom !== null &&
        atomsOverlap(state.gapLiteral, context.groupTailAtom)
    );
}

/**
 * Обрабатывает атом без квантификатора: он может стать разделителем между
 * двумя повторами или «хвостом», запускающим перебор разбиений.
 * @param state Накопленное состояние цепочки
 * @param context Атом и хвост его группы
 * @returns true, если цепочка опасна
 */
function consumePlainAtom(state: IChainState, context: IAtomContext): boolean {
    const nextGap = findPlainGap(state, context);
    const maxRun = state.branches.reduce((max, branch) => Math.max(max, branch.run), 0);
    const hasUnbounded = state.branches.some((branch) => branch.hasUnbounded);
    if (context.groupNullable && context.groupTailRun === 0) {
        // Необязательная группа без собственной цепочки (`(?:b?)`) может совпасть
        // с пустой строкой — не рвёт цепочку соседних повторов (`a+(?:b?)a+X`).
        state.gapLiteral = nextGap ?? state.gapLiteral;
        return false;
    }
    if (maxRun + context.groupTailRun >= 2 && (hasUnbounded || context.groupTailHasUnbounded)) {
        // Атом без квантификатора — «хвост», который может несовпасть и
        // запустить перебор разбиений. Цепочка может быть набрана и из
        // внешних атомов, и из хвоста внутри незаквантифицированной группы:
        // `(?:.*)(?:.*)x` — по одному `.*` в каждой группе + внешний хвост.
        return true;
    }
    if (context.groupTailRun > 0) {
        if (isGroupTailGapDanger(state, context)) {
            // Повтор внутри группы после литерала-разделителя: `a+a(?:a+)X`.
            return true;
        }
        // Группа с одиночной цепочкой внутри + внешний атом без
        // квантификатора: хвост группы «перезапускает» внешнюю цепочку
        state.branches = [
            {
                atom: context.groupTailAtom ?? context.atom,
                preciseAtom: context.groupTailAtom ?? context.preciseAtom,
                run: context.groupTailRun,
                hasUnbounded: context.groupTailHasUnbounded,
            },
        ];
    } else {
        state.branches = [];
    }
    state.gapLiteral = nextGap;
    return false;
}

/**
 * Публичная обёртка: опасен ли паттерн по правилам квантификаторных лестниц.
 * @param pattern Паттерн
 * @param flags Учитываемые флаги выражения
 * @returns true, если найдена опасная цепочка
 */
function hasSequentialQuantifierChain(pattern: string, flags: IRegexScanFlags): boolean {
    return scanQuantifierChain(pattern, 0, flags).dangerous;
}

/**
 * Пропускает интервальный квантификатор `{n}`/`{n,}`/`{n,m}`. Возвращает i, если это не интервал.
 */
function skipInterval(pattern: string, i: number): number {
    let k = i + 1;
    while (k < pattern.length && /\d/.test(pattern.charAt(k))) {
        k++;
    }
    if (k === i + 1) {
        return i;
    }
    if (pattern.charAt(k) === ',') {
        k++;
        while (k < pattern.length && /\d/.test(pattern.charAt(k))) {
            k++;
        }
    }
    return pattern.charAt(k) === '}' ? k + 1 : i;
}

/**
 * Идёт от закрывающей скобки назад к парной открывающей с учётом
 * вложенности и экранирования. Возвращает индекс `(` или -1.
 */
function findGroupStart(pattern: string, closeIndex: number): number {
    let depth = 0;
    for (let k = closeIndex; k >= 0; k--) {
        // Текущий символ экранирован нечётным числом бэкслешей — пропускаем пару
        let backslashes = 0;
        let t = k - 1;
        while (t >= 0 && pattern[t] === '\\') {
            backslashes++;
            t--;
        }
        if (backslashes % 2 === 1) {
            k = t + 1;
            continue;
        }
        const ch = pattern[k];
        if (ch === ')' && k !== closeIndex) {
            depth++;
        } else if (ch === '(') {
            if (depth === 0) {
                return k;
            }
            depth--;
        }
    }
    return -1;
}

/**
 * Пропускает префикс конструкции группы: (?:, (?=, (?!, (?<=, (?<!, (?<name>.
 * Иначе '?' из '(?:' ложно принимался за квантификатор внутри группы.
 */
function skipGroupPrefix(body: string): number {
    if (body[0] !== '?') {
        return 0;
    }
    if (body[1] === '<') {
        const close = body.indexOf('>', 2);
        return close === -1 ? body.length : close + 1;
    }
    return 2;
}

/** Элемент тела цикла: атом-класс и прочитанный после него квантификатор. */
interface IDelimitedLoopItem {
    readonly atom: TPatternAtom;
    readonly quant: IQuantifierInfo;
}

/**
 * Разбирает тело цикла на обязательные атомы-классы для проверки разделителей.
 * Лишняя пара скобок вокруг всего тела разворачивается; группы, backreference,
 * необязательные и переменные атомы не дают жёстких границ — возвращается null.
 * @param body Тело группы без внешних скобок
 * @param flags Учитываемые флаги выражения
 * @returns Элементы цикла (не меньше двух) или null, если тело не делимо
 */
function readDelimitedLoopItems(body: string, flags: IRegexScanFlags): IDelimitedLoopItem[] | null {
    if (isLookaroundGroup(body)) {
        return null;
    }
    const start = skipGroupPrefix(body);
    if (body.charAt(start) === '(' && skipGroupBody(body, start) === body.length) {
        const inner = body.slice(start + 1, -1);
        return readDelimitedLoopItems(inner, flags);
    }
    const items: IDelimitedLoopItem[] = [];
    let i = start;
    while (i < body.length) {
        if (isWordBoundaryAssertion(body, i)) {
            i += 2;
            continue;
        }
        const parsed = parseAtom(body, i, flags);
        if (!parsed || parsed.isBackreference || parsed.atom.t !== 'class') {
            return null;
        }
        i = parsed.next;
        const quantStart = i;
        const quant = readQuantifier(body, quantStart);
        // Атомы, которые могут совпасть с пустой строкой (`*`, `{0,}`, `?`),
        // не разделяют повторы: пропуск такого атома склеивает соседей.
        if (quant.isQuantified && quant.min < 1) {
            return null;
        }
        if (quant.isQuantified && !quant.isUnbounded) {
            const bounds =
                body.charAt(quantStart) === '{' ? getIntervalBounds(body, quantStart) : null;
            const isVariableInterval =
                bounds !== null && bounds.max > bounds.min && bounds.max >= 2;
            // Переменный интервал — не жёсткий разделитель; его разбирают
            // isAmbiguousLoopBody/прочие проверки.
            if (isVariableInterval) {
                return null;
            }
        }
        items.push({ atom: parsed.atom, quant });
        i = quant.next;
    }
    return items.length >= 2 ? items : null;
}

/**
 * Проверяет, что неограниченные атомы в теле цикла разделены обязательными
 * атомами с непересекающимися классами: `[.,]\d+`, `\s+[a-z]+`, `[a-z]+ `.
 * Такой цикл при стартовом якоре `^` детерминирован — каждый повтор
 * ограничен своим разделителем, перебора разбиений нет. Необязательные атомы
 * (`*`, `?`, `{0,}`) в тело не допускаются: их пропуск склеивает соседей.
 * @param body Тело группы без внешних скобок
 * @param flags Учитываемые флаги выражения
 * @returns true, если все неограниченные атомы ограничены непересекающимися соседями
 */
function isDelimitedUnboundedLoop(body: string, flags: IRegexScanFlags): boolean {
    const items = readDelimitedLoopItems(body, flags);
    if (!items) {
        return false;
    }
    let hasUnbounded = false;
    for (let index = 0; index < items.length; index++) {
        const item = items[index];
        if (!item || !item.quant.isUnbounded) {
            continue;
        }
        hasUnbounded = true;
        const prev = items[(index - 1 + items.length) % items.length];
        const next = items[(index + 1) % items.length];
        if (!prev || !next) {
            return false;
        }
        if (atomsOverlap(prev.atom, item.atom) || atomsOverlap(next.atom, item.atom)) {
            return false;
        }
    }
    return hasUnbounded;
}

/** Результат поверхностного сканирования тела группы на взрывные конструкции. */
interface IExplosiveBodyScan {
    explosive: boolean;
    hasUnbounded: boolean;
}

/**
 * Ищет в теле группы безусловно взрывные конструкции: backreference `\1`,
 * `[^]` (любой символ), альтернативу `|` или `.` вне классов, а также
 * неограниченные квантификаторы (`+`, `*`, `{n,}`).
 * @param body Тело группы без внешних скобок
 * @returns Признак взрывной конструкции и наличия неограниченного повтора
 */
function scanExplosiveBody(body: string): IExplosiveBodyScan {
    const start = skipGroupPrefix(body);
    let inClass = false;
    let hasUnbounded = false;
    for (let k = start; k < body.length; k++) {
        const ch = body.charAt(k);
        if (ch === '\\') {
            // Backreference/escape после бэкслеша: \1, \k<name> — повтор группы
            // с амбивалентной длиной. Квантифицированный backreference — источник
            // катастрофического бэктрекинга.
            if (k + 1 < body.length && /[1-9]/.test(body.charAt(k + 1))) {
                return { explosive: true, hasUnbounded };
            }
            k++;
            continue;
        }
        if (ch === '[') {
            inClass = true;
            // `[^]` — «любой символ», включая перевод строки: эквивалент `.` с s-флагом.
            // Классический строительный блок лестниц: ([a-z]+)[^]*\1z.
            if (body[k + 1] === '^' && body[k + 2] === ']') {
                return { explosive: true, hasUnbounded };
            }
            continue;
        }
        if (ch === ']') {
            inClass = false;
            continue;
        }
        if (inClass) {
            continue;
        }
        if (ch === '|' || ch === '.') {
            return { explosive: true, hasUnbounded };
        }
        if (ch === '+' || ch === '*') {
            hasUnbounded = true;
            continue;
        }
        if (ch === '{') {
            // Ограниченный интервал {n}/{n,m} безопасен; {n,} — неограниченный.
            const quant = readQuantifier(body, k);
            if (quant.isQuantified) {
                if (quant.isUnbounded) {
                    hasUnbounded = true;
                }
                // Не-интервальная фигурная скобка (литерал `{`) — пропускаем
                k = quant.next - 1;
            }
        }
    }
    return { explosive: false, hasUnbounded };
}

/**
 * Проверяет тело группы на источники катастрофического бэктрекинга:
 * НЕОГРАНИЧЕННЫЙ квантификатор (`+`, `*`, `{n,}`), альтернативу `|` или
 * «любой символ» `.` вне символьных классов.
 *
 * Ограниченные интервалы (`{n}`, `{n,m}`) перебора разбиений сами по себе
 * не порождают: `(\d{1,3}\.){3}\d{1,3}` (IP-адрес) — легитимный паттерн.
 * Неоднозначные разбиения без `+`/`|`/`.` в теле проверяет
 * isAmbiguousLoopBody: `(?:a?b?)+c` перебирает ~2^n разбиений.
 *
 * Неограниченный атом в теле с непересекающимися разделителями
 * (`^(?:[.,]\d+)*$`, `^(?:\s+[a-z]+)*$`) не взрывается: с якорем `^` каждое
 * разбиение привязано к разделителю. Без стартового якоря перебор позиций
 * запуска может быть квадратичным (`(\w+\.)+`), поэтому такие тела остаются
 * «взрывными».
 * @param body Тело группы без внешних скобок
 * @param flags Учитываемые флаги выражения
 * @param anchoredStart Паттерн начинается с `^` (не в многострочном режиме)
 * @returns true, если тело имеет взрывную структуру
 */
function isExplosiveGroupBody(
    body: string,
    flags: IRegexScanFlags,
    anchoredStart: boolean,
): boolean {
    const scan = scanExplosiveBody(body);
    if (scan.explosive) {
        return true;
    }
    if (!scan.hasUnbounded) {
        return false;
    }
    if (!anchoredStart) {
        return true;
    }
    return !isDelimitedUnboundedLoop(body, flags);
}

/**
 * Атом тела группы при токенизации: литеральный символ (в том числе
 * экранированный вроде `\.` или `\x41`) или «прочее» — символьный класс,
 * escape-класс (`\d`, `\w`), вложенная группа.
 */
interface ILoopAtom {
    isLiteral: boolean;
    char: string;
    /** Атом повторяется переменное число раз: `?` или `{n,m}` с max > min. */
    variable: boolean;
    /** Переменность задана квантификатором `?` (варианты {c, ''}), а не интервалом. */
    optional: boolean;
}

/**
 * Индекс символа за закрывающей `]` символьного класса, открытого на позиции
 * `start` (с учётом экранирования), либо -1, если класс не закрыт.
 */
function skipCharClass(body: string, start: number): number {
    let j = start + 1;
    if (body.charAt(j) === '^') {
        j++;
    }
    if (body.charAt(j) === ']') {
        j++;
    }
    while (j < body.length && body.charAt(j) !== ']') {
        if (body.charAt(j) === '\\') {
            j++;
        }
        j++;
    }
    return j < body.length ? j + 1 : -1;
}

/**
 * Индекс символа за закрывающей скобкой группы, открытой на позиции `start`
 * (префикс `(?:`/`(?<name>` пропускается), либо -1, если группа не закрыта.
 */
function skipGroupBody(body: string, start: number): number {
    let depth = 1;
    let j = start + 1;
    if (body.charAt(j) === '?') {
        if (body.charAt(j + 1) === '<') {
            const close = body.indexOf('>', j + 2);
            if (close === -1) {
                return -1;
            }
            j = close + 1;
        } else {
            j += 2;
        }
    }
    while (j < body.length && depth > 0) {
        if (body.charAt(j) === '\\') {
            j += 2;
            continue;
        }
        if (body.charAt(j) === '[') {
            const afterClass = skipCharClass(body, j);
            if (afterClass === -1) {
                return -1;
            }
            j = afterClass;
            continue;
        }
        if (body.charAt(j) === '(') {
            depth++;
        }
        if (body.charAt(j) === ')') {
            depth--;
        }
        j++;
    }
    return depth === 0 ? j : -1;
}

/**
 * Односимвольные escape с реальным символом: буквенное обозначение совпадает
 * с самим литералом (`\t` — таб и т.д.). Остальные буквенные escape (`\d`,
 * `\p`, `\c`, неизвестные) — не одиночный символ.
 */
const ESCAPE_CHAR_MAP: Readonly<Record<string, string>> = {
    t: '\t',
    n: '\n',
    r: '\r',
    f: '\f',
    v: '\v',
};

/**
 * Разбирает escape-последовательность в атом тела цикла. Литеральные escape
 * хранят РЕАЛЬНЫЙ символ (`\x41` — «A», а не буква «x»): иначе проверка
 * соседних литералов в isAmbiguousLoopBody сравнивала бы не те символы и
 * пропускала паттерны вида `(?:A?\x41)+` — эквивалент опасного `(?:A?A)+`.
 * Не поддаётся декодированию — не-литеральный атом (консервативно опасная
 * сторона).
 */
function readEscapeAtom(body: string, k: number): { atom: ILoopAtom; length: number } | null {
    const next = body.charAt(k + 1);
    if (!next) {
        return null;
    }
    const literal = (char: string, length: number): { atom: ILoopAtom; length: number } => ({
        atom: { isLiteral: true, char, variable: false, optional: false },
        length,
    });
    const notLiteral = (length: number): { atom: ILoopAtom; length: number } => ({
        atom: { isLiteral: false, char: '', variable: false, optional: false },
        length,
    });
    // До 4 hex-цифр: BMP — ровно один JS-символ. Суррогатные пары (\u{...}
    // из 5-6 цифр) посимвольной модели не соответствуют — консервативно
    // не-литерал.
    const hex = (text: string): string | null =>
        /^[0-9a-fA-F]{1,4}$/.test(text) ? String.fromCharCode(parseInt(text, 16)) : null;
    if (next === 'x') {
        const char = hex(body.slice(k + 2, k + 4));
        return char !== null && body.slice(k + 2, k + 4).length === 2
            ? literal(char, 4)
            : notLiteral(2);
    }
    if (next === 'u') {
        if (body.charAt(k + 2) === '{') {
            const close = body.indexOf('}', k + 3);
            const char = close === -1 ? null : hex(body.slice(k + 3, close));
            return char !== null ? literal(char, close + 1 - k) : notLiteral(2);
        }
        const char = hex(body.slice(k + 2, k + 6));
        return char !== null && body.slice(k + 2, k + 6).length === 4
            ? literal(char, 6)
            : notLiteral(2);
    }
    // Цифры — ссылки назад/восьмеричные: совпадение зависит от контекста,
    // фиксированным литералом считать нельзя
    if (next >= '0' && next <= '9') {
        return notLiteral(2);
    }
    const mapped = ESCAPE_CHAR_MAP[next];
    if (mapped) {
        return literal(mapped, 2);
    }
    // \d/\w/\s/\p/\c и прочие буквенные — классы или конструкции с широким набором
    if (/[a-zA-Z]/.test(next)) {
        return notLiteral(2);
    }
    // Экранированная пунктуация — литерал самой себя (\. — точка)
    return literal(next, 2);
}

/**
 * Разбирает тело группы на атомы с учётом квантификаторов. Вложенные группы
 * консервативно считаются единым не-литеральным атомом (префикс `(?:`/`(?<name>`
 * не литерал). Возвращает null, если тело не разобралось, — вызывающий считает
 * его опасным.
 */
function tokenizeLoopBody(body: string): ILoopAtom[] | null {
    const atoms: ILoopAtom[] = [];
    let k = skipGroupPrefix(body);
    while (k < body.length) {
        const ch = body.charAt(k);
        if (ch === '\\') {
            const escaped = readEscapeAtom(body, k);
            if (!escaped) {
                return null;
            }
            atoms.push(escaped.atom);
            k += escaped.length;
        } else if (ch === '[') {
            const afterClass = skipCharClass(body, k);
            if (afterClass === -1) {
                return null;
            }
            atoms.push({ isLiteral: false, char: '', variable: false, optional: false });
            k = afterClass;
        } else if (ch === '(') {
            const afterGroup = skipGroupBody(body, k);
            if (afterGroup === -1) {
                return null;
            }
            atoms.push({ isLiteral: false, char: '', variable: false, optional: false });
            k = afterGroup;
        } else {
            atoms.push({ isLiteral: true, char: ch, variable: false, optional: false });
            k++;
        }
        const last = atoms[atoms.length - 1];
        if (!last) {
            return null;
        }
        const quantifier = body.charAt(k);
        if (quantifier === '?') {
            last.variable = true;
            last.optional = true;
            k++;
            if (body.charAt(k) === '?') {
                k++; // ленивый модификатор
            }
        } else if (quantifier === '+' || quantifier === '*') {
            // Неограниченный повтор одного атома: его границы проверяет
            // isDelimitedUnboundedLoop/isExplosiveGroupBody, а не переменность
            // длины атома. Ленивый модификатор `+?`/`*?` пропускаем.
            k++;
            if (body.charAt(k) === '?') {
                k++;
            }
        } else if (quantifier === '{') {
            const bounds = getIntervalBounds(body, k);
            if (bounds) {
                if (bounds.max > bounds.min) {
                    last.variable = true;
                }
                k = skipInterval(body, k);
                if (body.charAt(k) === '?') {
                    k++; // ленивый модификатор
                }
            }
        }
    }
    return atoms;
}

/**
 * Может ли повторяемое тело (под неограниченным квантификатором или большим
 * фиксированным интервалом) разбивать строку НЕОДНОЗНАЧНО — источник перебора
 * разбиений без `+`/`|`/`.` в теле. При переменной длине повтора число
 * разбиений растёт как числа Фибоначчи: `(?:\d\d?)+` — каждый повтор съедает
 * 1 или 2 цифры того же класса, 40 символов блокируют поток на ~20 с;
 * `(?:a?b?)+` — ~2^n.
 *
 * Два и более переменных атомов — всегда неоднозначно. Один переменный атом
 * безопасен, только если тело целиком литеральное и его соседние литералы
 * отличны от него (с учётом перехода через границу повторов): части
 * разбиения привязаны к позициям обязательных символов. `(ab?)`, `(a?b)`,
 * `(a?)` — безопасны; `(aa?)`, `(aba?)`, `(\d\d?)`, `([ab]a?)`,
 * `(\d{4}(-\d{2})?)` — неоднозначны. Одиночный атом с `?` даёт варианты
 * {c, ''}: пустая итерация завершает цикл, разбиение одно; одиночный атом с
 * интервалом (`(a{1,3})`) даёт несколько непустых вариантов длины —
 * неоднозначен (трибоначчи под 100 повторами).
 */
function isAmbiguousLoopBody(body: string, ignoreCase: boolean): boolean {
    const atoms = tokenizeLoopBody(body);
    if (!atoms) {
        return true;
    }
    const variableCount = atoms.filter((a) => a.variable).length;
    if (variableCount === 0) {
        return false;
    }
    if (variableCount >= 2) {
        // Переменные атомы дают несколько вариантов длины на каждый повтор —
        // соседние литералы не спасают: (a?b?) перебирает разбиения даже
        // с различными соседями
        return true;
    }
    // Единственный переменный атом: доказательство однозначности — только
    // для тела из одних литералов
    if (!atoms.every((a) => a.isLiteral)) {
        return true;
    }
    const index = atoms.findIndex((a) => a.variable);
    const atom = atoms[index];
    if (!atom) {
        return true;
    }
    if (atoms.length === 1) {
        // Единственный литеральный атом: безопасен только квантификатор '?'
        // (варианты {c, ''}); интервал даёт несколько непустых вариантов
        return !atom.optional;
    }
    const prev = atoms[index - 1] ?? atoms[atoms.length - 1];
    const next = atoms[index + 1] ?? atoms[0];
    if (!prev || !next) {
        return true;
    }
    // При флаге `i` «a» и «A» — один и тот же класс символов.
    const same = (left: string, right: string): boolean =>
        ignoreCase ? left.toLowerCase() === right.toLowerCase() : left === right;
    return same(prev.char, atom.char) || same(next.char, atom.char);
}

/**
 * Проверяет, опасна ли конкретная квантифицированная группа.
 * @param pattern Весь паттерн (нужны якорь и внешний интервал)
 * @param closeIndex Позиция закрывающей `)` группы
 * @param body Тело группы без внешних скобок
 * @param quant Квантификатор после группы
 * @param flags Учитываемые флаги выражения
 * @param anchoredStart Паттерн начинается с `^` (не в многострочном режиме)
 * @returns true, если группа порождает катастрофический перебор
 */
function isDangerousQuantifiedBody(
    pattern: string,
    closeIndex: number,
    body: string,
    quant: IQuantifierInfo,
    flags: IRegexScanFlags,
    anchoredStart: boolean,
): boolean {
    const outer = getIntervalBounds(pattern, closeIndex + 1);
    // Группа, которая реально повторяется: `?` и `{1}` выполняют тело
    // не более одного раза и экспоненциального перебора не дают.
    const repeatsBody = quant.isUnbounded || (outer !== null && outer.max >= 2);
    if (!repeatsBody) {
        return false;
    }
    if (isExplosiveGroupBody(body, flags, anchoredStart)) {
        return true;
    }
    // Интервал переменной длины под неограниченным внешним квантификатором: (?:a{2,3})+.
    // Фиксированный внешний интервал ((a{2,3}){3}) безопасен — это
    // то же фиксированное число повторов, что и развёртка.
    if (quant.isUnbounded && hasIntervalQuantifier(body)) {
        return true;
    }
    // Повтор переменной длины под переменным внешним интервалом:
    // (a{1,10}){1,10}, (\w{1,5}){1,20}, (a?){2,8}. Это тот же класс вложенных
    // квантификаторов, что (a+)+ (OWASP), только с ограниченными границами:
    // перебор разбиений всё равно экспоненциальный — (a{1,10}){1,10}$
    // на 40 символах блокирует поток на ~20 с.
    if (outer && outer.max > outer.min && outer.max >= 2 && hasVariableRepetition(body)) {
        return true;
    }
    // Неоднозначное разбиение строки под неограниченным внешним квантификатором:
    // (?:a?b?)+ (~2^n), (?:\d\d?)+ (числа Фибоначчи — 40 символов ~20 с).
    if (quant.isUnbounded && isAmbiguousLoopBody(body, flags.ignoreCase)) {
        return true;
    }
    // Фиксированный или открытый внешний интервал с max >= 10 и неоднозначным
    // разбиением тела: (?:a?b?){26}, (a{1,3}){100} — число разбиений
    // экспоненциально по числу повторов. Проверка однозначности, а не
    // «есть переменный атом»: литеральный якорь в теле ((a{1,3}b){20})
    // разбиение привязывает — такой паттерн остаётся разрешённым.
    return Boolean(outer && outer.max >= 10 && isAmbiguousLoopBody(body, flags.ignoreCase));
}

/**
 * Ищет квантифицированные группы с внутренними источниками катастрофического
 * бэктрекинга: НЕОГРАНИЧЕННЫЙ квантификатор (`+`, `*`, `{n,}`), альтернативу `|`
 * или «любой символ» `.` внутри группы, которая сама квантифицирована —
 * классика вида `(a+)+`, `(a|aa)+`, `(\w+\.)+`.
 *
 * Отдельный случай: ЛЮБОЙ интервальный квантификатор внутри группы,
 * повторённой неограниченным квантификатором (`(?:a{2,3})+`): интервал даёт
 * повторы переменной длины, а внешний `+` перебирает все разбиения.
 * IP-паттерн `(\d{1,3}\.){3}` сюда не попадает — его внешний квантификатор
 * фиксирован (`{3}`), перебора разбиений он не порождает.
 *
 * И ещё один: повтор переменной длины (`{n,m}`, `?`) внутри группы с переменным
 * внешним интервалом — `(a{1,10}){1,10}`, `(a?){2,8}`.
 *
 * И два последних без `+`/`|`/`.` в теле группы: два и более атомов переменной
 * длины (`?`, `{n,m}`) под неограниченным внешним квантификатором —
 * `(?:a?b?)+`, `(?:\d?\w?)+@`; фиксированный внешний интервал с `max >= 10`
 * и неоднозначным разбиением тела — `(?:a?b?){26}`, `(a{1,3}){100}`
 * (заякоренные тела вида `(a{1,3}b){20}` остаются разрешёнными). Порог 10:
 * при меньшем числе повторов перебор разбиений полиномиален и потока
 * не блокирует.
 *
 * Простые `(abc)+` и `(.{2})` с фиксированным интервалом безопасны.
 */
function hasDangerousQuantifiedGroup(
    pattern: string,
    flags: IRegexScanFlags,
    anchoredStart: boolean,
): boolean {
    for (let i = 0; i < pattern.length; i++) {
        if (pattern[i] === '\\') {
            i++;
            continue;
        }
        if (pattern[i] !== ')') {
            continue;
        }
        const quant = readQuantifier(pattern, i + 1);
        if (!quant.isQuantified) {
            continue;
        }
        const start = findGroupStart(pattern, i);
        if (start === -1) {
            continue;
        }
        const body = pattern.slice(start + 1, i);
        if (isDangerousQuantifiedBody(pattern, i, body, quant, flags, anchoredStart)) {
            return true;
        }
    }
    return false;
}

/**
 * Границы интервального квантификатора `{n}`, `{n,m}`, `{n,}` в позиции i.
 * @returns Границы (`max = Infinity` для `{n,}`) или null, если в позиции не интервал
 */
function getIntervalBounds(pattern: string, i: number): { min: number; max: number } | null {
    if (pattern[i] !== '{') {
        return null;
    }
    const close = skipInterval(pattern, i);
    if (close === i) {
        return null;
    }
    const [minRaw = '', maxRaw] = pattern.slice(i + 1, close - 1).split(',');
    const min = Number(minRaw);
    let max = min;
    if (maxRaw !== undefined) {
        max = maxRaw === '' ? Infinity : Number(maxRaw);
    }
    return { min, max };
}

/**
 * Есть ли в теле группы повтор переменной длины: интервал `{n,m}` с m > n
 * (или `{n,}`) либо необязательный атом `?`. `?` из префикса группы `(?:`
 * и ленивый модификатор после квантификатора (`a+?`) повтором не считаются.
 */
function hasVariableRepetition(body: string): boolean {
    for (let k = 0; k < body.length; k++) {
        const ch = body.charAt(k);
        if (ch === '\\') {
            k++;
            continue;
        }
        if (ch === '[') {
            k++;
            while (k < body.length && body.charAt(k) !== ']') {
                if (body.charAt(k) === '\\') {
                    k++;
                }
                k++;
            }
            continue;
        }
        if (ch === '{') {
            const bounds = getIntervalBounds(body, k);
            if (bounds && bounds.max > bounds.min) {
                return true;
            }
            continue;
        }
        if (ch === '?' && k > 0 && !'(+*?}'.includes(body.charAt(k - 1))) {
            return true;
        }
    }
    return false;
}

/**
 * Есть ли в теле группы интервальный квантификатор переменной длины
 * `{n,m}` (m > n) или `{n,}`. Фиксированный `{n}` длину не меняет, поэтому
 * `(?:,\d{3})*` безопасен. Используется для детекта `(?:a{2,3})+`.
 */
function hasIntervalQuantifier(body: string): boolean {
    for (let k = 0; k < body.length; k++) {
        if (body.charAt(k) === '\\') {
            k++;
            continue;
        }
        if (body.charAt(k) === '[') {
            // Класс символов: до закрывающей `]` (с учётом экранирования)
            k++;
            while (k < body.length && body.charAt(k) !== ']') {
                if (body.charAt(k) === '\\') {
                    k++;
                }
                k++;
            }
            continue;
        }
        if (body.charAt(k) === '{') {
            const bounds = getIntervalBounds(body, k);
            if (bounds && bounds.max > bounds.min) {
                return true;
            }
        }
    }
    return false;
}

/**
 * Проверяет регулярное выражение на потенциальные ReDoS-уязвимости.
 *
 * Использует эвристический анализ для выявления опасных паттернов:
 * - Вложенные квантификаторы: (a+)+, (a*)*, (a|aa)+
 * - Квантифицированные группы с квантификатором/альтернативой/точкой внутри
 * - Альтернативы с пересекающимися паттернами: (a|aa)
 * - Повторяющиеся квантифицируемые группы: (a+){10,100}
 * - Интервалы под квантификатором: (?:a{2,3})+
 * - Слишком глубокая вложенность скобок (>5 уровней)
 * - Слишком длинные шаблоны (>1000 символов)
 *
 * @param {string} pattern - Регулярное выражение для проверки (при isRegex=true — source уже скомпилированного RegExp)
 * @param {boolean} isRegex - Если true, pattern — source уже скомпилированного RegExp (пропуск проверки компиляции)
 * @param {string} [flags] - Флаги выражения: при `i` `a+` и `A+` считаются одним классом
 * @returns {boolean} true если выражение вероятно безопасно, false если обнаружена потенциальная уязвимость
 */
export function isRegexLikelySafe(pattern: string, isRegex: boolean, flags?: string): boolean {
    try {
        if (!isRegex) {
            new RegExp(pattern, flags);
        }
        // 1. Защита от слишком длинных шаблонов (DoS через размер)
        if (pattern.length > 1000) {
            return false;
        }

        // 2. Основные ReDoS-эвристики

        const flagsStr = typeof flags === 'string' ? flags : '';
        const scanFlags: IRegexScanFlags = {
            ignoreCase: flagsStr.includes('i'),
            dotAll: flagsStr.includes('s'),
        };
        const anchoredStart = isAnchoredStartPattern(pattern, flagsStr.includes('m'));

        // Квантифицированная группа с «взрывным» содержимым: (a+)+, (a|aa)+, (.*x)+
        if (hasDangerousQuantifiedGroup(pattern, scanFlags, anchoredStart)) {
            return false;
        }

        // Лестница квантифицированных атомов с пересекающимися классами:
        // .*.*.*x, x+x+y, \w*\w*\w*! — источник n²–n³ бэктрекинга без групп
        if (hasSequentialQuantifierChain(pattern, scanFlags)) {
            return false;
        }

        // Интервал под квантификатором: (?:a{2,3})+
        // Альтернативы с пересекающимися паттернами: (a|aa), (a|a+)
        // Простой признак: один терм — префикс другого
        // Точное определение сложно без AST, но часто такие паттерны содержат:
        // - `|` внутри группы + повторяющиеся символы
        const hasPipeInGroup = REG_PIPE.test(pattern);
        if (hasPipeInGroup) {
            // Дополнительная эвристика: есть ли повторяющиеся символы или квантификаторы?
            if (REG_EV1.test(pattern)) {
                return false;
            }
            if (REG_EV2.test(pattern)) {
                return false;
            }
        }

        // Слишком глубокая вложенность скобок — признак сложности
        let depth = 0;
        let maxDepth = 0;
        for (let i = 0; i < pattern.length; i++) {
            if (pattern[i] === '\\' && i + 1 < pattern.length) {
                i++; // пропускаем экранированный символ
                continue;
            }
            if (pattern[i] === '(') {
                depth++;
            } else if (pattern[i] === ')') {
                depth--;
            }
            if (depth < 0) {
                return false; // некорректная скобочная структура
            }
            if (depth > maxDepth) {
                maxDepth = depth;
            }
        }
        return maxDepth <= 5;
    } catch {
        return false;
    }
}
