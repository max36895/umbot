/**
 * Автоматы Ахо–Корасик для поиска команд по подстрокам.
 *
 * Бор хранится в плоских типизированных массивах (CSR): дети узла — отрезок
 * массивов кодов и узлов, отсортированный по коду (бинарный поиск), а переходы
 * из корня — таблица по коду символа: автомат возвращается в корень на каждом
 * символе, с которым не начался шаблон. Поиск не аллоцирует, память — порядка
 * 20 байт на узел и несколько КБ на таблицу переходов из корня. Модуль
 * внутренний: используется планом поиска CommandReg и не входит в публичный API.
 */
import { foldCode } from './RegexPrefilter';

/** Нет значения (нет позиции / нет узла). */
const NONE = 0x7fffffff;

/** На короткой строке обход дешевле, чем поиск следующего корневого символа. */
const MIN_TEXT_LENGTH_FOR_ROOT_SKIP = 128;
/**
 * На коротком отрезке пропуск не окупается: indexOf или exec регулярки сам
 * проходит текст, поэтому до порога дешевле обходить символы подряд.
 */
const MIN_ROOT_SKIP = 24;
/** Сколько неокупающихся пропусков допускается, прежде чем текст обходится подряд. */
const MAX_SHORT_ROOT_SKIPS = 8;

/**
 * Бор с суффиксными ссылками.
 */
interface ITrie {
    childStart: Int32Array;
    childCount: Int32Array;
    childCode: Uint16Array;
    childNode: Int32Array;
    /**
     * Переходы из корня: rootPage — номер страницы для старшего байта кода
     * (-1 — таких корневых символов нет), в странице 256 узлов по младшему байту
     * (-1 — ребра нет).
     */
    rootPage: Int32Array;
    rootNode: Int32Array;
    /** Суффиксная ссылка узла */
    fail: Int32Array;
    /** Узлы в порядке обхода в ширину (корень первым): родитель раньше потомков */
    order: Int32Array;
    /** Номера строк, оканчивающихся в узле */
    terminal: number[][];
}

/**
 * Таблица переходов из корня: для каждого встречающегося старшего байта кода —
 * страница из 256 узлов по младшему байту.
 * @param codes Коды корневых рёбер (первые `count`)
 * @param nodes Узлы корневых рёбер
 * @param count Число корневых рёбер
 * @returns Страницы; -1 — ребра нет
 */
function buildRootTable(
    codes: Uint16Array,
    nodes: Int32Array,
    count: number,
): Pick<ITrie, 'rootPage' | 'rootNode'> {
    const page = new Int32Array(256).fill(-1);
    let pageCount = 0;
    for (let k = 0; k < count; k++) {
        const high = (codes[k] as number) >>> 8;
        if (page[high] === -1) {
            page[high] = pageCount++;
        }
    }
    const node = new Int32Array(pageCount << 8).fill(-1);
    for (let k = 0; k < count; k++) {
        const code = codes[k] as number;
        node[((page[code >>> 8] as number) << 8) + (code & 255)] = nodes[k] as number;
    }
    return { rootPage: page, rootNode: node };
}

/**
 * Строит бор со ссылками неудач по набору строк.
 * @param patterns Строки (номер строки — индекс в массиве)
 * @returns Бор
 */
function buildTrie(patterns: readonly string[]): ITrie {
    // Сборка идёт на Map (только на время построения), затем упаковывается в CSR.
    const children: Map<number, number>[] = [new Map()];
    const terminal: number[][] = [[]];
    for (let id = 0; id < patterns.length; id++) {
        const pattern = patterns[id] as string;
        let node = 0;
        for (let i = 0; i < pattern.length; i++) {
            const code = pattern.charCodeAt(i);
            const map = children[node] as Map<number, number>;
            let next = map.get(code);
            if (next === undefined) {
                next = children.length;
                children.push(new Map());
                terminal.push([]);
                map.set(code, next);
            }
            node = next;
        }
        (terminal[node] as number[]).push(id);
    }
    const n = children.length;
    const childStart = new Int32Array(n);
    const childCount = new Int32Array(n);
    let edges = 0;
    for (const map of children) {
        edges += map.size;
    }
    const childCode = new Uint16Array(edges);
    const childNode = new Int32Array(edges);
    let e = 0;
    for (let i = 0; i < n; i++) {
        const map = children[i] as Map<number, number>;
        childStart[i] = e;
        childCount[i] = map.size;
        for (const code of [...map.keys()].sort((a, b) => a - b)) {
            childCode[e] = code;
            childNode[e] = map.get(code) as number;
            e++;
        }
    }
    // Корневые рёбра упакованы первыми: у корня childStart равен 0.
    const { rootPage, rootNode } = buildRootTable(childCode, childNode, childCount[0] as number);
    const trie: ITrie = {
        childStart,
        childCount,
        childCode,
        childNode,
        rootPage,
        rootNode,
        fail: new Int32Array(n),
        order: new Int32Array(n),
        terminal,
    };
    // Ссылки неудач — обходом в ширину: у родителя ссылка уже посчитана.
    let head = 0;
    let tail = 1;
    trie.order[0] = 0;
    while (head < tail) {
        const u = trie.order[head++] as number;
        const start = childStart[u] as number;
        const count = childCount[u] as number;
        for (let k = 0; k < count; k++) {
            const code = childCode[start + k] as number;
            const v = childNode[start + k] as number;
            trie.fail[v] = u === 0 ? 0 : step(trie, trie.fail[u] as number, code);
            trie.order[tail++] = v;
        }
    }
    return trie;
}

/**
 * Ребёнок узла по коду символа.
 * @param trie Бор
 * @param node Узел
 * @param code Код символа
 * @returns Номер узла-ребёнка или -1
 */
function child(trie: ITrie, node: number, code: number): number {
    let lo = trie.childStart[node] as number;
    let hi = lo + (trie.childCount[node] as number) - 1;
    const codes = trie.childCode;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const c = codes[mid] as number;
        if (c === code) {
            return trie.childNode[mid] as number;
        }
        if (c < code) {
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    return -1;
}

/**
 * Переход из корня по коду символа.
 * @param trie Бор
 * @param code Код символа
 * @returns Номер узла-ребёнка или -1
 */
function rootStep(trie: ITrie, code: number): number {
    const page = trie.rootPage[code >>> 8] as number;
    return page < 0 ? -1 : (trie.rootNode[(page << 8) + (code & 255)] as number);
}

/**
 * Переход автомата: ребёнок по коду либо переход по ссылкам неудач.
 * @param trie Бор
 * @param node Текущий узел
 * @param code Код символа
 * @returns Следующий узел (0 — корень)
 */
function step(trie: ITrie, node: number, code: number): number {
    let current = node;
    for (;;) {
        const next = current === 0 ? rootStep(trie, code) : child(trie, current, code);
        if (next >= 0) {
            return next;
        }
        if (current === 0) {
            return 0;
        }
        current = trie.fail[current] as number;
    }
}

/**
 * Класс корневых символов: находит в тексте позицию, с которой может начаться
 * совпадение. Коды задаются escape-последовательностями, чтобы служебные
 * символы класса и суррогаты попадали в него как есть.
 * @param codes Коды корневых рёбер (первые `count`)
 * @param count Число корневых рёбер
 * @returns Регулярка с флагом g: начало поиска задаётся через lastIndex
 */
function buildRootClass(codes: Uint16Array, count: number): RegExp {
    let source = '[';
    for (let k = 0; k < count; k++) {
        source += `\\u${(codes[k] as number).toString(16).padStart(4, '0')}`;
    }
    return new RegExp(`${source}]`, 'g');
}

/**
 * Индекс строковых слотов команд: какая из команд, зарегистрированных раньше
 * остальных, содержит свой слот в тексте как подстроку. O(длина текста)
 * вместо перебора всех команд.
 */
export class LiteralIndex {
    readonly #trie: ITrie;
    /** Минимальная позиция среди строк, оканчивающихся в узле или его суффиксах */
    readonly #best: Int32Array;
    readonly #firstPosition: number;
    /**
     * Чем в тексте ищется следующий корневой символ: строка из одного символа
     * (indexOf), регулярка-класс или null, когда корневых символов нет.
     */
    readonly #rootFinder: string | RegExp | null;

    /**
     * @param patterns Слоты: `[подстрока, позиция команды в снимке]`
     */
    constructor(patterns: readonly [string, number][]) {
        let first = NONE;
        this.#trie = buildTrie(
            patterns.map(([slot, position]) => {
                first = Math.min(first, position);
                return slot;
            }),
        );
        this.#firstPosition = first;
        const { childCode, childCount, order, fail, terminal } = this.#trie;
        const rootCount = childCount[0] as number;
        this.#rootFinder =
            rootCount === 1
                ? String.fromCharCode(childCode[0] as number)
                : rootCount > 1
                  ? buildRootClass(childCode, rootCount)
                  : null;
        this.#best = new Int32Array(order.length).fill(NONE);
        // Обход в ширину: минимум суффикса (fail) уже посчитан. Цепочка ссылок
        // заканчивается в корне, поэтому пустой слот («» — входит в любой текст)
        // учитывается во всех узлах.
        for (let k = 0; k < order.length; k++) {
            const node = order[k] as number;
            let best = k === 0 ? NONE : (this.#best[fail[node] as number] as number);
            for (const id of terminal[node] as number[]) {
                best = Math.min(best, (patterns[id] as [string, number])[1]);
            }
            this.#best[node] = best;
        }
    }

    /**
     * Минимальная позиция команды, слот которой входит в текст как подстрока.
     * @param text Текст запроса
     * @returns Позиция в снимке команд или -1, если совпадений нет
     */
    firstMatch(text: string): number {
        const result = this.#best[0] as number;
        if (result === this.#firstPosition) {
            return result === NONE ? -1 : result;
        }
        if (text.length >= MIN_TEXT_LENGTH_FOR_ROOT_SKIP && this.#rootFinder !== null) {
            return this.#scanWithRootSkip(text, result);
        }
        return this.#scan(text, 0, result);
    }

    /** Обычный обход с позиции, на которой автомат находится в корне. */
    #scan(text: string, start: number, initialPosition: number): number {
        const trie = this.#trie;
        const best = this.#best;
        const first = this.#firstPosition;
        let result = initialPosition;
        let node = 0;
        for (let i = start; i < text.length; i++) {
            node = step(trie, node, text.charCodeAt(i));
            const position = best[node] as number;
            if (position < result) {
                if (position === first) {
                    return position;
                }
                result = position;
            }
        }
        return result === NONE ? -1 : result;
    }

    /** Позиция ближайшего корневого символа не раньше `from` или -1. */
    #findRoot(text: string, from: number): number {
        const finder = this.#rootFinder;
        if (typeof finder === 'string') {
            return text.indexOf(finder, from);
        }
        if (finder === null) {
            return -1;
        }
        // lastIndex задаётся перед каждым поиском, поэтому состояние регулярки между запросами не важно.
        finder.lastIndex = from;
        const match = finder.exec(text);
        return match === null ? -1 : match.index;
    }

    /**
     * Обход с пропусками: в корне совпадение может начаться только с корневого
     * символа, поэтому отрезок до него ищется нативно, без прохода по символам.
     */
    #scanWithRootSkip(text: string, initialPosition: number): number {
        const trie = this.#trie;
        const best = this.#best;
        const first = this.#firstPosition;
        let result = initialPosition;
        let node = 0;
        let shortSkips = 0;
        for (let i = 0; i < text.length; i++) {
            if (node === 0) {
                const next = this.#findRoot(text, i);
                if (next === -1) {
                    break;
                }
                if (next - i < MIN_ROOT_SKIP && ++shortSkips === MAX_SHORT_ROOT_SKIPS) {
                    return this.#scan(text, i, result);
                }
                i = next;
            }
            node = step(trie, node, text.charCodeAt(i));
            const position = best[node] as number;
            if (position < result) {
                if (position === first) {
                    return position;
                }
                result = position;
            }
        }
        return result === NONE ? -1 : result;
    }
}

/**
 * Набор подстрок с поиском всех вхождений в свёрнутом по регистру тексте
 * (см. foldCode) — основа префильтра регулярок.
 */
export class LiteralSet {
    readonly #trie: ITrie;
    /** Ближайший по суффиксным ссылкам узел, где оканчивается хотя бы одна строка */
    readonly #outLink: Int32Array;
    readonly #stamp: Uint32Array;
    #gen = 0;
    /** Номера подстрок, найденных последним {@link scan} (первые {@link matchedCount}). */
    readonly matched: Int32Array;
    /** Сколько подстрок нашёл последний {@link scan}. */
    matchedCount = 0;

    /**
     * @param literals Подстроки, уже свёрнутые foldCode (номер — индекс в массиве)
     */
    constructor(literals: readonly string[]) {
        this.#trie = buildTrie(literals);
        const { order, fail, terminal } = this.#trie;
        this.#outLink = new Int32Array(order.length).fill(-1);
        for (let k = 1; k < order.length; k++) {
            const node = order[k] as number;
            const f = fail[node] as number;
            this.#outLink[node] = (terminal[f] as number[]).length
                ? f
                : (this.#outLink[f] as number);
        }
        this.#stamp = new Uint32Array(literals.length);
        this.matched = new Int32Array(literals.length);
    }

    /**
     * Находит все подстроки набора в тексте. Результат — {@link matched} и
     * {@link has} до следующего вызова.
     * @param text Текст запроса
     */
    scan(text: string): void {
        this.#gen++;
        if (this.#gen === 0xffffffff) {
            this.#stamp.fill(0);
            this.#gen = 1;
        }
        const gen = this.#gen;
        const stamp = this.#stamp;
        const matched = this.matched;
        const trie = this.#trie;
        const terminal = trie.terminal;
        const outLink = this.#outLink;
        let count = 0;
        let node = 0;
        for (let i = 0; i < text.length; i++) {
            node = step(trie, node, foldCode(text.charCodeAt(i)));
            for (let o = node; o > 0; o = outLink[o] as number) {
                for (const id of terminal[o] as number[]) {
                    if (stamp[id] !== gen) {
                        stamp[id] = gen;
                        matched[count++] = id;
                    }
                }
            }
        }
        this.matchedCount = count;
    }

    /**
     * Входила ли подстрока в текст последнего {@link scan}.
     * @param id Номер подстроки
     * @returns true — подстрока найдена
     */
    has(id: number): boolean {
        return this.#stamp[id] === this.#gen;
    }
}
