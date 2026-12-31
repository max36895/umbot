import { ILogger, TLoggerCb } from '../interfaces/ILogger';
import {
    getRegExp,
    getRegExpOrSelf,
    __$usedRe2,
    isRegex,
    TPatternRegExp,
} from '../../utils/standard/RegExp';
import { isRegexLikelySafe } from './utils';
import os from 'os';
import type { BotController } from '../../controller';
import { TAppPlugin } from '../interfaces/IAppContext';
import { TCommandGroupMode } from '../interfaces/IBot';
import { Text } from '../../utils/standard/Text';
import { FALLBACK_COMMAND } from '../constants';
import type { TEventType } from '../events';
import { LiteralIndex, LiteralSet } from './LiteralIndex';
import {
    anchoredLiteralPrefix,
    requiredLiteral,
    foldString,
    groupSourceLiterals,
} from './RegexPrefilter';

/**
 * С какого числа литеральных команд поиск подстрок идёт через индекс
 * (LiteralIndex). На малых базах перебор нескольких команд дешевле автомата.
 */
const LITERAL_INDEX_MIN_COMMANDS = 16;

/**
 * С какого числа команд с обязательной подстрокой строится префильтр регулярок.
 * На малых базах проверить регулярки подряд дешевле, чем сканировать текст.
 */
const PREFILTER_MIN_CHECKS = 16;

/**
 * Через сколько мс после первой регистрации пачки команд собирается план
 * поиска (чуть позже debounce-сборки регулярок групп — 35 мс). План читает
 * актуальный список команд в момент срабатывания, поэтому более ранняя сборка
 * корректна; команды, добавленные после, взводят таймер заново.
 */
const PLAN_BUILD_DELAY = 40;

/**
 * Сколько поисков обслуживает простой план (без индексов), пока не сработал
 * таймер сборки полного. Нужен для циклов без выхода в event loop (бенчмарки,
 * пакетная обработка): там таймер не срабатывает, а полный план всё равно нужен.
 */
const SIMPLE_PLAN_SEARCHES = 64;

/** Участник группы регулярок: имя и позиция в снимке команд. @internal */
export interface IGroupMember {
    readonly name: string;
    readonly position: number;
}

/** Уникальные начальные литералы одной автоматически собранной группы. @internal */
export interface IGroupPrefixIndex {
    readonly length: number;
    readonly members: ReadonlyMap<string, IGroupMember>;
}

/**
 * План поиска команд (см. {@link CommandReg.getSearchPlan}). Позиции — индексы
 * в снимке команд {@link CommandReg.commandsList}, то есть порядок регистрации.
 * @internal Внутренняя структура конвейера поиска, может меняться.
 */
export interface ISearchPlan {
    /** Индекс строковых слотов литеральных команд; null — команд мало, индекс не нужен */
    literal: LiteralIndex | null;
    /** Группа регулярок для позиции её первого (по регистрации) участника */
    groups: (IGroupData | undefined)[];
    /** Участники группы в порядке регистрации для позиции `groups` */
    groupMembers: (readonly IGroupMember[] | undefined)[];
    /** Индексы групп, для которых начало текста однозначно выбирает участника. */
    groupPrefixes: ReadonlyMap<number, IGroupPrefixIndex> | null;
    /** Префильтр регулярок; null — не нужен (мало регулярок или кастомный движок) */
    prefilter: LiteralSet | null;
    /** Позиции для проверки по порядку (без литеральных команд и участников групп) */
    visit: Int32Array;
    /** Позиции без обязательной подстроки — проверяются всегда (при префильтре) */
    always: Int32Array;
    /** Номер подстроки префильтра → позиции, которым она нужна */
    idPositions: Int32Array[];
    /** Буфер кандидатов: переиспользуется, поиск синхронный */
    scratch: Int32Array;
}

type TSearchPlanGroups = Pick<ISearchPlan, 'groups' | 'groupMembers' | 'groupPrefixes'> & {
    covered: Uint8Array;
};

/**
 * Данные группы команд для оптимизации поиска.
 * Используется внутренне фреймворком для группировки команд с RegExp.
 */
export interface IGroupData {
    /**
     * Имена команд в этой группе
     */
    commands: string[];
    /**
     * Объединённое регулярное выражение для группы. Строка — временная стадия
     * до debounce-пересборки (компилируется через getGroupRegExpCompiled),
     * `null` — группа ещё не собрана.
     */
    regExp: RegExp | null | string;
    /**
     * Флаги объединённого выражения группы. По умолчанию `ium`; группа из
     * команд, у которых все слоты — RegExp (без isPattern), собирается
     * с флагами самих слотов, чтобы склейка не меняла их семантику.
     */
    flags?: string;
}

/**
 * Кэш скомпилированных регулярных выражений групп, чей паттерн хранится строкой
 * (случай, когда количество групп превысило MAX_COUNT_FOR_GROUP). Ключ — объект
 * группы, значение — паттерн, для которого собран RegExp: строка паттерна растёт
 * при добавлении команд, поэтому кэш сверяет её и пересобирает только при изменении.
 */
const groupCompiledRegExp = new WeakMap<IGroupData, { pattern: string; regExp: RegExp }>();

const GROUP_SOURCE_TOKENS = /\\[\s\S]|\[|\]|\(/g;
const NON_CAPTURING_HEADER = /^\(\?(?:[:=!]|<[=!])/;
const BACKREFERENCE_STARTS = '123456789gk';

/**
 * Убирает захваты из слота для поиска команды. Исходный слот остаётся источником ctx.match.
 * Ссылки на захваты и десятичные escape-последовательности требуют исходной нумерации.
 */
function groupSlotSource(source: string, unicodeSets: boolean): string | null {
    let result = '';
    let from = 0;
    let classDepth = 0;
    for (const { 0: token, index } of source.matchAll(GROUP_SOURCE_TOKENS)) {
        // RE2 может трактовать \Q…\E как буквальный текст, включая скобки и классы.
        if (token === '\\Q') {
            return null;
        }
        if (token === '[' && (unicodeSets || classDepth === 0)) {
            classDepth++;
        } else if (classDepth > 0) {
            if (token === ']') {
                classDepth--;
            }
        } else if (token.startsWith('\\') && BACKREFERENCE_STARTS.includes(token.charAt(1))) {
            return null;
        } else if (token === '(') {
            let end = index + 1;
            if (source[end] === '?') {
                if (NON_CAPTURING_HEADER.test(source.slice(index, index + 4))) {
                    continue;
                }
                if (!source.startsWith('(?<', index)) {
                    return null;
                }
                end = source.indexOf('>', index + 3) + 1;
                if (end === 0) {
                    return null;
                }
            }
            result += source.slice(from, index) + '(?:';
            from = end;
        }
    }
    return from === 0 ? source : result + source.slice(from);
}

/** Собирает ветви безопасного группового поиска без промежуточных захватов. */
function groupSlotsSource(slots: TSlots, flags: string): string | null {
    const unicodeSets = flags.includes('v');
    const parts: string[] = [];
    for (const slot of slots) {
        const source = groupSlotSource(typeof slot === 'string' ? slot : slot.source, unicodeSets);
        if (source === null) {
            return null;
        }
        parts.push(source);
    }
    return parts.join('|');
}

/**
 * Пытается скомпилировать регулярное выражение, не выбрасывая SyntaxError наружу.
 * Нужен для проверки слотов и склеек групп на этапе регистрации и в таймере:
 * битое выражение не должно ронять ни addCommand, ни фоновый процесс.
 * @param pattern Шаблон или массив шаблонов
 * @param flags Флаги регулярного выражения
 * @param customReg Кастомный конструктор RegExp (если подключён)
 * @returns Скомпилированное выражение или null при ошибке компиляции
 */
function tryCompileRegExp(
    pattern: Parameters<typeof getRegExp>[0],
    flags: string,
    customReg?: RegExpConstructor,
): RegExp | null {
    try {
        return getRegExp(pattern, flags, customReg);
    } catch {
        return null;
    }
}

/**
 * Возвращает скомпилированное регулярное выражение группы.
 * Для строкового паттерна результат кэшируется: перекомпиляция на каждом запросе
 * в горячем пути поиска команд стоила заметного CPU.
 * @param groupData Данные группы
 * @param customReg Кастомный конструктор RegExp (например, re2)
 * @returns Скомпилированное выражение или null, если группа пуста
 */
export function getGroupRegExpCompiled(
    groupData: IGroupData,
    customReg?: RegExpConstructor,
): RegExp | null {
    if (groupData.regExp === null) {
        return null;
    }
    if (typeof groupData.regExp !== 'string') {
        return groupData.regExp;
    }
    const cached = groupCompiledRegExp.get(groupData);
    if (cached && cached.pattern === groupData.regExp) {
        return cached.regExp;
    }
    const regExp = tryCompileRegExp(groupData.regExp, groupData.flags ?? 'ium', customReg);
    if (!regExp) {
        // Защита горячего пути: сбой компиляции не должен ронять обработку запроса.
        return null;
    }
    // Прогреваем регулярку сразу после компиляции — первые вызовы .test/.exec
    // у нового объекта заметно медленнее.
    regExp.test('__umbot_testing');
    regExp.test('');
    groupCompiledRegExp.set(groupData, { pattern: groupData.regExp, regExp });
    return regExp;
}

const LIMIT_COMMANDS = [1e4, 5e4, 1e5];
// Глобальные лимиты, возможно, можно вынести в конфигурацию
let MAX_COUNT_FOR_GROUP = 0;
let MAX_COUNT_FOR_REG = 0;

/**
 * Устанавливает ограничение на количество активных регулярных выражений. Нужна для того, чтобы приложение не падало под нагрузкой.
 */
function setMemoryLimit(): void {
    const total = os.totalmem();
    // re2 гораздо лучше работает с оперативной памятью, а также ограничение на использование памяти не такое суровое:
    // например, нативный RegExp уронит node при 3 400 группах либо при 68 000 обычных регулярках
    // (в этот лимит никогда не попадём, так как максимум активных регулярок порядка 10 000)
    if (total < 0.8 * 1024 ** 3) {
        MAX_COUNT_FOR_GROUP = 200;
        MAX_COUNT_FOR_REG = 1000;
    } else if (total < 1.5 * 1024 ** 3) {
        MAX_COUNT_FOR_GROUP = 800;
        MAX_COUNT_FOR_REG = 1400;
    } else if (total < 3 * 1024 ** 3) {
        MAX_COUNT_FOR_GROUP = 1500;
        MAX_COUNT_FOR_REG = 3000;
    } else {
        MAX_COUNT_FOR_GROUP = 6800;
        MAX_COUNT_FOR_REG = 7000;
    }

    // Если re2 нет, количество активных регулярок для групп нужно сильно сократить, иначе возможно падение nodejs:
    // для групп — в 20 раз, для одиночных регулярных выражений — вдвое
    if (!__$usedRe2) {
        MAX_COUNT_FOR_GROUP /= 20;
        MAX_COUNT_FOR_REG /= 2;
    }
}

setMemoryLimit();

/**
 * Результат проверки слотов на опасные регулярные выражения (ReDoS):
 * статус и, в зависимости от режима strictMode, безопасные либо исходные слоты.
 */
export interface IDangerRegex {
    status: boolean;
    slots: TSlots;
}

/**
 * Служебные данные группы, которые не входят в публичный {@link IGroupData}.
 * Хранятся отдельно, чтобы карта `regexpGroup` оставалась единственным местом
 * состава группы, а состояние сборки не расходилось с ним после удаления команд.
 */
interface IGroupState {
    butchRegexp: string[];
    regLength: number;
    regExpSize: number;
    flags: string;
    automatic: boolean;
    compileTimer: ReturnType<typeof setTimeout> | undefined;
}

const groupStates = new WeakMap<IGroupData, IGroupState>();

/**
 * Возвращает служебное состояние группы, создавая его при необходимости.
 * @param groupData Данные группы
 * @param flags Флаги склейки
 * @returns Состояние сборки группы
 */
function getGroupState(groupData: IGroupData, flags: string = 'ium'): IGroupState {
    let state = groupStates.get(groupData);
    if (!state) {
        state = {
            butchRegexp: [],
            regLength: 0,
            regExpSize: 0,
            flags,
            automatic: false,
            compileTimer: undefined,
        };
        groupStates.set(groupData, state);
    }
    return state;
}

/**
 * Останавливает отложенную компиляцию группы, если она запланирована.
 * @param state Состояние группы
 */
function clearGroupCompileTimer(state: IGroupState): void {
    if (state.compileTimer !== undefined) {
        clearTimeout(state.compileTimer);
        state.compileTimer = undefined;
    }
}

/**
 * Тип для слотов команд
 */
export type TSlots = TPatternRegExp[];

/**
 * Параметры команды
 *
 * Определяет структуру команды, включая триггеры активации,
 * флаг использования регулярных выражений и функцию-обработчик.
 *
 * @example
 * ```ts
 * const command: ICommandParam = {
 *   slots: ['привет', 'здравствуй'],
 *   isPattern: false,
 *   isRegExpString: false,
 *   cb: (text, controller) => {
 *     controller.text = 'Привет! Рад вас видеть!';
 *   }
 * };
 * ```
 */
export interface ICommandParam<TBotController extends BotController = BotController> {
    /**
     * Триггеры активации команды
     *
     * Массив слов или регулярных выражений для активации команды.
     */
    slots?: TSlots;
    /**
     * Флаг использования регулярных выражений
     *
     * Если true, строки в slots интерпретируются как регулярные выражения.
     */
    isPattern?: boolean;
    /**
     * Команда срабатывает только на текст, равный слоту (без поиска подстроки).
     * Так регистрируются действия кнопок `bot.addAction`.
     */
    isExact?: boolean;
    /**
     * Функция-обработчик команды
     *
     * @param {string} userCommand - Текст команды пользователя
     * @param {BotController} botController - Контроллер с бизнес-логикой приложения для управления ответом
     * @returns {void | string | Promise<void | string>} - Строка ответа или void
     *
     * Если функция возвращает строку, она автоматически устанавливается как ответ для платформы.
     */
    cb: (
        userCommand: string,
        botController: TBotController,
    ) => void | string | Promise<void | string>;

    /**
     * Имя группы. Актуально для регулярок
     * @private
     */
    __$groupName?: string | null;
    /**
     * Скомпилированное регулярное выражение
     */
    regExp?: RegExp;
    /**
     * true, если слот-строка скомпилирована как регулярное выражение (isPattern).
     */
    isRegExpString: boolean;
    /**
     * Предвычисленный быстрый путь: у команды ровно один слот, он RegExp без
     * stateful-флагов `g`/`y`, и кастомный движок regexp не подключён.
     * Поиск вызывает `test` напрямую, минуя обёртку Text.isSayText.
     * @private
     */
    __$singleStatelessRegExp?: RegExp;
    /**
     * Исходные слоты pattern-команды с явным `isPattern: true` и несколькими
     * слотами: RegExp-слоты заменены строкой (source) и проверяются с флагами
     * `ium`, как и объединённое выражение команды.
     * @private
     */
    __$patternSlots?: TSlots;
}

/**
 * Параметры конфигурации шага диалога.
 *
 * Используется для регистрации шагов в системе. Между сессиями персистится
 * только указатель активного шага (oldIntentName в state/userData); сами
 * определения шагов живут в памяти приложения. Активный шаг автоматически
 * восстанавливается при повторном входе пользователя в навык.
 *
 * @example
 * ```ts
 * // Обычный шаг
 * const step: IStepParam = {
 *   stepName: 'hello',
 *   cb: (ctx) => {
 *     ctx.text = 'Привет! Рад вас видеть!';
 *   }
 * };
 *
 * // Шаг с условием пропуска (возврат false)
 * const stepWithFallback: IStepParam = {
 *   stepName: 'expired_game',
 *   cb: (ctx) => {
 *     if (ctx.messageId === 0) {
 *          return false; // Пропустить шаг
 *     }
 *     ctx.text = 'Продолжаем игру...';
 *   }
 * };
 * ```
 */
export interface IStepParam<TBotController extends BotController = BotController> {
    /**
     * Уникальное имя шага. Используется для идентификации и сохранения в сессии.
     */
    stepName: string;
    /**
     * Функция-обработчик шага. Вызывается при активации шага.
     * Если шаг обрабатывать не нужно, то можно вернуть false. В таком случае фреймворк посчитает что шаг не был найден, и продолжит выполнение своей логики с поиском команд.
     *
     * @param {BotController} botController - Контроллер с бизнес-логикой приложения для управления ответом
     * @returns Результат шага (см. варианты ниже):
     * - `void` или `Promise<void>` — шаг активен. Обработка останавливается на этом шаге, ожидается ввод пользователя.
     * - `false` (или `Promise<false>` у async-обработчика) — шаг **игнорируется**. Фреймворк считает,
     *   что шаг не применим, и передаёт управление дальше (команды → интенты → fallback).
     * - строка (или `Promise<string>`) — шаг активен, строка становится текстом ответа
     *   (`ctx.text`), как у обработчика `addCommand`.
     *
     * @example
     * ```ts
     * bot.addStep('ask_name', (ctx) => `Приятно познакомиться, ${ctx.originalUserCommand}!`);
     * ```
     */
    cb: (botController: TBotController) => void | false | string | Promise<void | false | string>;
}

/**
 * Параметры событийного обработчика (`bot.addEvent`).
 *
 * Обработчик получает контроллер, у которого адаптер уже заполнил `eventType`
 * и поля события (`userCommand`, `payload`, `requestObject`).
 */
export interface IEventParam<TBotController extends BotController = BotController> {
    /**
     * Универсальный тип события, на который подписан обработчик.
     */
    eventType: TEventType;
    /**
     * Функция-обработчик события. Вызывается до поиска шагов и команд.
     *
     * Как и обработчик команды, может вернуть строку — она станет текстом ответа.
     * `false` (в том числе `Promise<false>` из async-обработчика) означает «событие
     * не моё»: перебор продолжится со следующего обработчика, а после исчерпания —
     * обычный конвейер (шаг → команда → интент → fallback).
     */
    cb: (botController: TBotController) => void | false | string | Promise<void | false | string>;
}

/**
 * Тип для функции обработки кастомного обработчика команд.
 * Кастомный обработчик может быть как синхронным, так и асинхронным. В случае успешного нахождения команды, возвращается название этой команды. В противном случае возвращается null
 * @param userCommand - Команда пользователя
 * @param commands - Список всех зарегистрированных команд
 * @returns {string | null | Promise<string | null>} - Имя найденной команды или null, если совпадений нет
 */
export type TCommandResolver = (
    userCommand: string,
    commands: Map<string, ICommandParam>,
) => string | null | Promise<string | null>;

/**
 * Класс, который берет на себя всю обязанность за регистрацию команд и шагов.
 * Экземпляр не создаётся напрямую — он доступен как `ctx.appContext.command`
 * в обработчиках и middleware.
 *
 * @example
 * ```ts
 * // Динамическая регистрация команды из middleware или обработчика
 * ctx.appContext.command.addCommand('dyn', ['динамика'], (cmd, ctrl) => {
 *     ctrl.text = 'Команда добавлена в рантайме';
 * });
 * ```
 */
export class CommandReg {
    #regExpCommandCount = 0;

    /**
     * Сгруппированные регулярные выражения. Начинает отрабатывать как только было задано более 300 регулярных выражений
     */
    public regexpGroup: Map<string, IGroupData> = new Map();

    /**
     * Открытая группа, в которую добавляются следующие pattern-команды.
     * Ссылается на тот же объект, что лежит в {@link regexpGroup}: после
     * удаления участников группа пересобирается на месте, поэтому указатель
     * не может разойтись с картой.
     */
    #openGroup: IGroupData | null = null;

    /**
     * Добавленные команды для обработки
     */
    public commands: Map<string, ICommandParam> = new Map();

    /**
     * Победитель точного совпадения для строкового слота. Горячий путь читает
     * только эту карту — без поиска по очереди дублей.
     */
    readonly #exactMatchMap = new Map<string, string>();
    /** Счётчики уникальных слотов по длине в кодовых единицах UTF-16. */
    readonly #exactSlotLengths = new Map<number, number>();
    #maxExactSlotLength = -1;

    /** Добавляет слот, которого ещё нет в точном индексе. Смена победителя длину не меняет. */
    #addExactSlot(slot: string, commandName: string): void {
        this.#exactMatchMap.set(slot, commandName);
        const length = slot.length;
        this.#exactSlotLengths.set(length, (this.#exactSlotLengths.get(length) ?? 0) + 1);
        this.#maxExactSlotLength = Math.max(this.#maxExactSlotLength, length);
    }

    /** Удаляет уникальный слот и пересчитывает максимум, если исчезла последняя запись этой длины. */
    #deleteExactSlot(slot: string): void {
        if (!this.#exactMatchMap.delete(slot)) {
            return;
        }
        const length = slot.length;
        const count = this.#exactSlotLengths.get(length) ?? 0;
        if (count > 1) {
            this.#exactSlotLengths.set(length, count - 1);
            return;
        }
        this.#exactSlotLengths.delete(length);
        if (length === this.#maxExactSlotLength) {
            let maxLength = -1;
            for (const liveLength of this.#exactSlotLengths.keys()) {
                maxLength = Math.max(maxLength, liveLength);
            }
            this.#maxExactSlotLength = maxLength;
        }
    }

    /**
     * Команды, зарегистрированные на тот же строковый слот после победителя,
     * в порядке регистрации. Создаётся только при коллизиях слотов.
     */
    #exactMatchShadow: Map<string, string[]> | null = null;
    /**
     * Снимок команд для горячего цикла поиска.
     *
     * Перебор Map через `for...of` аллоцирует пару-массив на каждой итерации —
     * при скане тысяч команд это лишний мусор на каждый запрос. Снимок хранится
     * обычным массивом пар и пересобирается лениво: мутации только помечают
     * его флагом, пересборка происходит при первом поиске. Источник правды —
     * {@link commands} (Map).
     */
    public commandsList: [string, ICommandParam][] = [];

    #commandsListDirty = true;

    /**
     * Возвращает актуальный снимок команд, пересобирая его при необходимости.
     * Вызывается из горячего цикла поиска команд: при неизменном наборе команд
     * (обычный прод-режим) стоимость — одна проверка булевого флага.
     */
    public getActualCommandsList(): [string, ICommandParam][] {
        if (this.#commandsListDirty) {
            this.commandsList = [];
            for (const entry of this.commands) {
                this.commandsList.push(entry);
            }
            this.#commandsListDirty = false;
            this.#searchPlan = null;
        }
        return this.commandsList;
    }

    #searchPlan: ISearchPlan | null = null;

    #planTimer: ReturnType<typeof setTimeout> | undefined;

    /**
     * Помечает снимок устаревшим и откладывает сборку полного плана поиска: при
     * массовой регистрации команд индексы строятся один раз и вне пути запроса.
     */
    #markDirty(): void {
        this.#commandsListDirty = true;
        this.#searchPlan = null;
        if (this.#planTimer) {
            return;
        }
        this.#planTimer = setTimeout(() => {
            this.#planTimer = undefined;
            this.#setPlan(this.#buildPlan(this.getActualCommandsList(), true), true);
        }, PLAN_BUILD_DELAY).unref();
    }

    /**
     * План поиска команд под текущий снимок: индекс строковых слотов,
     * префильтр регулярок и позиции для обхода. Полный план строится отложенно
     * после регистрации команд. Запрос, пришедший раньше (serverless: команды
     * регистрируются прямо перед первым запросом), получает простой план без
     * индексов — сборка индексов на 1000 команд в холодном процессе стоит
     * миллисекунды, а перебор для одного запроса дешевле.
     *
     * @internal Используется конвейером поиска BotController.
     * @returns План поиска
     */
    public getSearchPlan(): ISearchPlan {
        const list = this.getActualCommandsList();
        if (this.#searchPlan !== null && !this.#planIsSimple) {
            return this.#searchPlan;
        }
        // Страховка для циклов без выхода в event loop (таймер не срабатывает):
        // после SIMPLE_PLAN_SEARCHES поисков полный план строится на пути запроса.
        const full =
            this.#planTimer === undefined || ++this.#simplePlanSearches > SIMPLE_PLAN_SEARCHES;
        if (this.#searchPlan === null || full) {
            this.#setPlan(this.#buildPlan(list, full), full);
        }
        return this.#searchPlan as ISearchPlan;
    }

    #planIsSimple = false;
    #simplePlanSearches = 0;

    /**
     * Сохраняет план поиска.
     * @param plan План
     * @param full true — полный план (с индексами)
     */
    #setPlan(plan: ISearchPlan, full: boolean): void {
        this.#searchPlan = plan;
        this.#planIsSimple = !full;
        this.#simplePlanSearches = 0;
        if (full && this.#planTimer) {
            clearTimeout(this.#planTimer);
            this.#planTimer = undefined;
        }
    }

    /**
     * Группирует живые команды по группам регулярных выражений, сортируя участников
     * по позиции регистрации. Группа проверяется по позиции самого раннего участника:
     * перерегистрация старой команды сохраняет её позицию в Map.
     * @param positions Позиции команд в списке
     * @returns Группы и их живые участники
     */
    #collectGroupMembers(positions: ReadonlyMap<string, number>): Map<IGroupData, IGroupMember[]> {
        const groupMembers = new Map<IGroupData, IGroupMember[]>();
        for (const group of this.regexpGroup.values()) {
            if (groupMembers.has(group)) {
                continue;
            }
            const members: IGroupMember[] = [];
            for (const memberName of group.commands) {
                const position = positions.get(memberName);
                if (position !== undefined) {
                    members.push({ name: memberName, position });
                }
            }
            if (members.length > 0) {
                members.sort((a, b) => a.position - b.position);
                groupMembers.set(group, members);
            }
        }
        return groupMembers;
    }

    /** Строит индекс только для группы, в которой один префикс ведёт к одной команде. */
    #indexGroupPrefixes(
        group: IGroupData,
        members: readonly IGroupMember[],
        list: readonly [string, ICommandParam][],
    ): IGroupPrefixIndex | null {
        const flags = group.flags;
        if (flags === undefined || members.length < 2) {
            return null;
        }
        let length = Infinity;
        const prefixes: string[] = [];
        for (const { position } of members) {
            const command = list[position]?.[1];
            const slot = command?.slots?.length === 1 ? command.slots[0] : undefined;
            if (
                command?.isExact ||
                !(slot instanceof RegExp) ||
                Object.getPrototypeOf(slot) !== RegExp.prototype ||
                Reflect.ownKeys(slot).length !== 1 ||
                slot.flags !== flags
            ) {
                // У штатного RegExp единственное собственное свойство — lastIndex.
                // Пользовательские методы проверки могут менять результат сопоставления.
                return null;
            }
            const prefix = anchoredLiteralPrefix(slot.source, flags);
            if (prefix === null) {
                return null;
            }
            length = Math.min(length, prefix.length);
            prefixes.push(prefix);
        }
        const byPrefix = new Map<string, IGroupMember>();
        for (let i = 0; i < members.length; i++) {
            byPrefix.set((prefixes[i] as string).slice(0, length), members[i] as IGroupMember);
        }
        return byPrefix.size === members.length ? { length, members: byPrefix } : null;
    }

    /** Расставляет группы в порядке команд и подготавливает доступные префиксные индексы. */
    #buildPlanGroups(
        list: readonly [string, ICommandParam][],
        positions: ReadonlyMap<string, number>,
        full: boolean,
    ): TSearchPlanGroups {
        const groups: (IGroupData | undefined)[] = new Array(list.length);
        const groupMembers: (readonly IGroupMember[] | undefined)[] = new Array(list.length);
        const covered = new Uint8Array(list.length);
        const indexPrefixes = full && !__$usedRe2 && !this.plugins.regExp;
        let groupPrefixes: Map<number, IGroupPrefixIndex> | null = null;
        for (const [group, members] of this.#collectGroupMembers(positions)) {
            const first = members[0] as IGroupMember;
            groups[first.position] = group;
            groupMembers[first.position] = members;
            if (indexPrefixes && groupStates.get(group)?.automatic) {
                const prefixes = this.#indexGroupPrefixes(group, members, list);
                if (prefixes) {
                    (groupPrefixes ??= new Map()).set(first.position, prefixes);
                }
            }
            for (const member of members) {
                if (member.position !== first.position) {
                    covered[member.position] = 1;
                }
            }
        }
        return { groups, groupMembers, groupPrefixes, covered };
    }

    /**
     * Строит план поиска.
     * @param list Снимок команд
     * @param full true — с индексом подстрок и префильтром регулярок; false —
     *   только порядок обхода (дёшево, для запросов до отложенной сборки)
     * @returns План поиска
     */
    #buildPlan(list: [string, ICommandParam][], full: boolean): ISearchPlan {
        const positions = new Map<string, number>();
        let literalCommands = 0;
        for (let i = 0; i < list.length; i++) {
            const [name, command] = list[i] as [string, ICommandParam];
            positions.set(name, i);
            if (this.#isLiteralCommand(name, command)) {
                literalCommands++;
            }
        }
        const { groups, groupMembers, groupPrefixes, covered } = this.#buildPlanGroups(
            list,
            positions,
            full,
        );
        const useIndex = full && literalCommands >= LITERAL_INDEX_MIN_COMMANDS;
        const patterns: [string, number][] = [];
        const visit: number[] = [];
        for (let i = 0; i < list.length; i++) {
            const [name, command] = list[i] as [string, ICommandParam];
            if (command.isExact) {
                // Ищется только по точному совпадению (getExactMatchCommand), не подстрокой.
                continue;
            }
            if (useIndex && this.#isLiteralCommand(name, command)) {
                for (const slot of command.slots as string[]) {
                    patterns.push([slot, i]);
                }
            } else if (!covered[i]) {
                visit.push(i);
            }
        }
        const { prefilter, required } = full
            ? this.#buildPrefilter(list, visit, groups)
            : { prefilter: null, required: [] };
        const always: number[] = [];
        const idPositions: number[][] = [];
        // Позиция попадает в кандидаты по разу на каждую найденную подстроку —
        // буфер рассчитан на все пары «подстрока → позиция».
        let pairs = 0;
        for (const i of visit) {
            const req = required[i];
            if (req === undefined) {
                always.push(i);
                continue;
            }
            for (const id of req) {
                (idPositions[id] ??= []).push(i);
                pairs++;
            }
        }
        return {
            literal: useIndex ? new LiteralIndex(patterns) : null,
            groups,
            groupMembers,
            groupPrefixes,
            prefilter,
            visit: Int32Array.from(visit),
            always: Int32Array.from(always),
            idPositions: Array.from(idPositions, (p) => Int32Array.from(p ?? [])),
            scratch: new Int32Array(always.length + pairs),
        };
    }

    /**
     * Обязательные подстроки команды — по одной на слот (см. requiredLiteral).
     * @param command Команда
     * @returns Подстроки или null, если хотя бы у одного слота обязательной
     *   подстроки нет (такую команду проверяем всегда)
     */
    #commandLiterals(command: ICommandParam): string[] | null {
        const slots = command.__$patternSlots ?? command.slots;
        if (!slots?.length) {
            return null;
        }
        const res: string[] = [];
        for (const slot of slots) {
            let lit: string | null = null;
            if (isRegex(slot)) {
                lit = requiredLiteral(slot.source, slot.flags);
            } else if (command.isPattern) {
                lit = requiredLiteral(slot, 'ium');
            } else if (slot.length) {
                // Строковый слот ищется подстрокой — он сам и есть обязательная подстрока.
                lit = foldString(slot);
            }
            if (lit === null) {
                return null;
            }
            res.push(lit);
        }
        return res;
    }

    /**
     * Строит префильтр регулярок для позиций обхода.
     * @param list Снимок команд
     * @param visit Позиции, которые проверяются по порядку
     * @param groups Группы регулярок по позиции хоста
     * @returns Префильтр (null — не нужен) и номера подстрок для каждой позиции
     */
    #buildPrefilter(
        list: [string, ICommandParam][],
        visit: number[],
        groups: (IGroupData | undefined)[],
    ): { prefilter: LiteralSet | null; required: (number[] | undefined)[] } {
        const none = { prefilter: null, required: [] };
        if (this.plugins.regExp) {
            // Кастомный движок (re2) может трактовать синтаксис иначе — не рискуем.
            return none;
        }
        const required: (number[] | undefined)[] = [];
        const literals: string[] = [];
        const ids = new Map<string, number>();
        let checks = 0;
        for (const i of visit) {
            const [name, command] = list[i] as [string, ICommandParam];
            if (name === FALLBACK_COMMAND) {
                continue;
            }
            const group = command.isPattern ? groups[i] : undefined;
            // Для группы подстроки берутся из её скомпилированной регулярки, а не
            // из текущих команд: префильтр отражает ровно то, что исполняется.
            const lits = group
                ? groupSourceLiterals(
                      typeof group.regExp === 'string' ? group.regExp : group.regExp?.source,
                      group.flags ?? 'ium',
                  )
                : this.#commandLiterals(command);
            if (lits === null || lits.length === 0) {
                continue;
            }
            const own = new Set<number>();
            for (const lit of lits) {
                let id = ids.get(lit);
                if (id === undefined) {
                    id = literals.length;
                    literals.push(lit);
                    ids.set(lit, id);
                }
                own.add(id);
            }
            required[i] = [...own];
            checks++;
        }
        if (checks < PREFILTER_MIN_CHECKS) {
            return none;
        }
        return { prefilter: new LiteralSet(literals), required };
    }

    /**
     * Команда проверяется только подстроками: не fallback, без isPattern,
     * все слоты — строки.
     * @param name Имя команды
     * @param command Команда
     * @returns true — команду обслуживает индекс строковых слотов
     */
    #isLiteralCommand(name: string, command: ICommandParam): boolean {
        if (name === FALLBACK_COMMAND || command.isPattern || !command.slots?.length) {
            return false;
        }
        for (const slot of command.slots) {
            if (typeof slot !== 'string') {
                return false;
            }
        }
        return true;
    }

    /**
     * Добавленные шаги для обработки
     */
    public steps: Map<string, IStepParam> = new Map();

    /**
     * Флаг строгого режима работы приложения.
     * В строгом режиме работы, все ReDoS регулярные выражения не будут добавляться.
     */
    public strictMode: boolean = false;

    #commandGroupMode: TCommandGroupMode = 'auto';

    /**
     * Кастомизация поиска команд.
     */
    public customCommandResolver: TCommandResolver | undefined;

    private readonly logError: TLoggerCb;
    private readonly logWarn: TLoggerCb;
    private readonly plugins: TAppPlugin;

    /**
     * Конструктор класса CommandReg.
     *
     * @param {ILogger} logger - Логгер для вывода предупреждений и ошибок
     * @param {TAppPlugin} plugins - Плагины приложения (для получения кастомного RegExp)
     */
    constructor(logger: ILogger, plugins: TAppPlugin) {
        this.logWarn = logger.warn as TLoggerCb;
        this.logError = logger.error as TLoggerCb;
        this.plugins = plugins;
    }

    /**
     * Поиск команды по точному совпадению (без RegExp).
     *
     * @param {string} userCommand - Команда пользователя (в нижнем регистре)
     * @returns {string | undefined} Имя найденной команды или undefined
     */
    getExactMatchCommand(userCommand: string): string | undefined {
        // Если совпадение невозможно по длине, строку не нужно хешировать.
        if (userCommand.length > this.#maxExactSlotLength) {
            return undefined;
        }
        return this.#exactMatchMap.get(userCommand);
    }

    /**
     * Возвращает конструктор RegExp (например, re2), заданный плагином regExp,
     * для компиляции регулярных выражений. Если плагин не подключён — undefined.
     */
    getCustomRegExp(): RegExpConstructor | undefined {
        const reg = this.plugins.regExp;
        if (reg) {
            return typeof reg === 'function' ? reg() : reg.getData();
        }
        return undefined;
    }

    /**
     * Устанавливает режим группировки регулярных выражений.
     *
     * @param {TCommandGroupMode} mode - Режим группировки: 'auto', 'group' или 'no-group'
     */
    setCommandGroupMode(mode: TCommandGroupMode): void {
        this.#commandGroupMode = mode;
    }

    /**
     * Сообщает о найденном небезопасном регулярном выражении.
     *
     * Уровень намеренно зависит от окружения. Без `re2` движок регулярных выражений
     * Node подвержен катастрофическому бэктрекингу: одно сообщение пользователя
     * может занять поток на минуты, и бот перестанет отвечать вообще всем.
     * Поэтому такая связка — это ошибка, а не предупреждение.
     *
     * @param patterns Небезопасные шаблоны
     */
    #logDangerRegex(patterns: string): void {
        const base = `Найдено небезопасное регулярное выражение (ReDoS), проверьте его корректность: ${patterns}`;
        if (this.strictMode) {
            this.logError(`${base}. Выражение отключено (strictMode).`, {});
            return;
        }
        if (!__$usedRe2) {
            this.logError(
                `${base}. Пакет re2 не установлен, поэтому выражение выполняется штатным движком Node ` +
                    'с экспоненциальным бэктрекингом: специально подобранное сообщение пользователя ' +
                    'заблокирует поток и бот перестанет отвечать всем. Установите re2 (npm i re2) ' +
                    'либо включите strictMode, либо перепишите выражение.',
                {},
            );
            return;
        }
        // re2 совместим не со всеми выражениями (lookaround, обратные ссылки):
        // такие шаблоны getRegExp/getRegExpOrSelf пересобирают штатным движком,
        // поэтому честная формулировка — про совместимые, а не про все.
        this.logWarn(`${base}. Совместимые с re2 выражения выполняются без бэктрекинга.`, {});
    }

    /**
     * Проверяет, что переданное регулярное выражение не содержит уязвимых к ReDoS конструкций.
     *
     * Некомпилируемые строковые слоты отбрасываются всегда: такой шаблон упал бы
     * `SyntaxError` на первом запросе. Для ReDoS-опасных, но валидных выражений:
     * - в обычном режиме пишется сообщение (ошибка без `re2`, предупреждение с ним),
     *   и выражение используется как есть;
     * - в `strictMode` — пишется ошибка, и небезопасные слоты отбрасываются
     *   (`status: false`; для одиночного RegExp возвращаются пустые слоты,
     *   для массива — только безопасные слоты).
     *
     * @param slots Слот(ы) или регулярное выражение для проверки.
     * @returns Допущенные слоты: без некомпилируемых, в strictMode — только безопасные.
     */
    isDangerRegex(slots: TSlots | RegExp): IDangerRegex {
        if (isRegex(slots)) {
            if (!isRegexLikelySafe(slots.source, true, slots.flags)) {
                this.#logDangerRegex(slots.source);
                if (this.strictMode) {
                    return {
                        status: false,
                        slots: [],
                    };
                }
                return { status: false, slots: [slots] };
            }
            return {
                status: true,
                slots: [slots],
            };
        }
        const acceptedSlots: TSlots = [];
        const dangerErrors: string[] = [];
        const syntaxErrors: string[] = [];
        for (const slot of slots) {
            const isReg = isRegex(slot);
            const slotStr = isReg ? slot.source : slot;
            let compiles = true;
            if (!isReg) {
                try {
                    // Строковый pattern-слот компилируется с flags 'ium'; без флагов
                    // шаблон вроде «a{» прошёл бы проверку, но упал на компиляции.
                    new RegExp(slotStr, 'ium');
                } catch {
                    compiles = false;
                }
            }
            if (!compiles) {
                syntaxErrors.push(slotStr);
                continue;
            }
            const slotFlags = isReg ? slot.flags : 'ium';
            if (isRegexLikelySafe(slotStr, true, slotFlags)) {
                acceptedSlots.push(slot);
            } else {
                dangerErrors.push(slotStr);
                // В обычном режиме опасное, но валидное выражение работает как раньше.
                if (!this.strictMode) {
                    acceptedSlots.push(slot);
                }
            }
        }
        if (syntaxErrors.length > 0) {
            this.logError(
                `Найдено некомпилируемое регулярное выражение, проверьте его корректность: ${syntaxErrors.join(', ')}. Выражение отключено.`,
                {},
            );
        }
        if (dangerErrors.length > 0) {
            this.#logDangerRegex(dangerErrors.join(', '));
        }
        return {
            status: dangerErrors.length === 0 && syntaxErrors.length === 0,
            slots: acceptedSlots,
        };
    }

    /**
     * Планирует фоновую компиляцию группы через 35 мс. Таймер один на группу:
     * пока он не сработал, новые команды дописываются в живой паттерн, и
     * компилируется уже полный набор.
     * @param groupData Данные группы
     */
    #scheduleGroupCompile(groupData: IGroupData): void {
        const state = getGroupState(groupData, groupData.flags ?? 'ium');
        if (state.compileTimer !== undefined) {
            clearTimeout(state.compileTimer);
        }
        state.compileTimer = setTimeout(() => {
            state.compileTimer = undefined;
            const pattern = groupData.regExp;
            if (typeof pattern !== 'string' || pattern === '') {
                return;
            }
            const regExp = tryCompileRegExp(
                pattern,
                groupData.flags ?? state.flags,
                this.getCustomRegExp(),
            );
            if (!regExp) {
                this.logError(
                    'Группа регулярных выражений: не удалось скомпилировать объединённое выражение; группа будет пропущена при поиске.',
                    {},
                );
                return;
            }
            // Прогреваем регулярку: первые вызовы .test/.exec у нового объекта
            // заметно медленнее, а группа проверяется на каждом подходящем запросе.
            regExp.test('__umbot_testing');
            regExp.test('');
            groupData.regExp = regExp;
            groupCompiledRegExp.set(groupData, { pattern, regExp });
        }, 35).unref();
    }

    /**
     * Строит паттерн очередной команды группы без изменения состояния группы.
     * @param state Состояние группы
     * @param body Альтернативы слотов добавляемой команды
     * @returns Паттерн команды, итоговый паттерн группы и длина добавленного паттерна
     */
    #buildGroupPatternAppend(
        state: IGroupState,
        body: string,
    ): { pat: string; pattern: string; patLength: number } {
        const groupIndex = state.butchRegexp.length;
        // Для уменьшения длины регулярного выражения, а также для исключения случая,
        // когда имя команды может быть некорректным для имени группы, сами задаём корректное имя с учётом индекса
        const pat = `(?<_${groupIndex}>${body})`;
        const patterns = [...state.butchRegexp, pat];
        return { pat, pattern: patterns.join('|'), patLength: pat.length };
    }

    /**
     * Фиксирует уже проверенный паттерн в состоянии группы и переводит
     * объединённое выражение в режим отложенной компиляции.
     * @param groupData Данные группы
     * @param state Состояние группы
     * @param append Добавляемый паттерн
     * @param flags Флаги склейки группы
     * @param useReg true — запланировать компиляцию, false — оставить строкой
     */
    #commitGroupPattern(
        groupData: IGroupData,
        state: IGroupState,
        append: { pat: string; pattern: string; patLength: number },
        flags: string,
        useReg: boolean,
    ): void {
        state.flags = flags;
        groupData.flags = flags;
        state.butchRegexp.push(append.pat);
        state.regExpSize += append.patLength;
        groupData.regExp = append.pattern;
        if (useReg) {
            this.#scheduleGroupCompile(groupData);
        } else {
            clearGroupCompileTimer(state);
        }
    }

    /**
     * Закрывает текущую группу, чтобы следующая отдельная команда не попала внутрь её диапазона.
     */
    #closeRegexpGroup(): void {
        if (!this.#openGroup) {
            return;
        }
        const group = this.#openGroup;
        this.#openGroup = null;
        const hostName = group.commands[0];
        if (hostName && this.regexpGroup.get(hostName) === group && group.commands.length < 2) {
            this.regexpGroup.delete(hostName);
            const hostCommand = this.commands.get(hostName);
            if (hostCommand?.__$groupName === hostName) {
                delete hostCommand.__$groupName;
            }
            clearGroupCompileTimer(getGroupState(group, group.flags ?? 'ium'));
        }
    }

    /**
     * Пишет ошибку о невозможности собрать общее выражение группы.
     * @param commandName Имя команды, для которой не удалось собрать группу
     */
    #logGroupCompileFailure(commandName: string): void {
        this.logError(
            `Команда "${commandName}": не удалось собрать общее выражение группы регулярных выражений — команда зарегистрирована отдельно.`,
            {},
        );
    }

    /**
     * Открывает новую группу с единственной командой.
     * @param commandName Имя команды-хоста
     * @param body Альтернативы слотов
     * @param slotCount Количество слотов команды
     * @param flags Флаги склейки группы
     * @returns Имя команды (хост группы) или commandName без группы, если выражение не компилируется
     */
    #startRegexpGroup(commandName: string, body: string, slotCount: number, flags: string): string {
        // Имя команды — публичный произвольный идентификатор и не может быть
        // именем capture-группы: например, дефис недопустим в RegExp.
        // Поиск группы всегда использует числовые имена _0, _1, … .
        const pat = `(?<_0>${body})`;
        const compiled = tryCompileRegExp(pat, flags, this.getCustomRegExp());
        if (!compiled) {
            this.#logGroupCompileFailure(commandName);
            return commandName;
        }
        const useReg = this.regexpGroup.size < MAX_COUNT_FOR_GROUP;
        const groupData: IGroupData = {
            commands: [commandName],
            // При достижении лимита активных групп паттерн остаётся строкой и
            // компилируется лениво через getGroupRegExpCompiled при первом поиске.
            regExp: useReg ? compiled : pat,
            flags,
        };
        const state = getGroupState(groupData, flags);
        state.butchRegexp = [pat];
        state.regLength = slotCount;
        state.regExpSize = pat.length;
        state.flags = flags;
        state.automatic = this.#commandGroupMode === 'auto';
        this.regexpGroup.set(commandName, groupData);
        this.#openGroup = groupData;
        return commandName;
    }

    #addRegexpInGroup(
        commandName: string,
        slots: TSlots,
        isRegexp: boolean,
        flags: string = 'ium',
    ): string | null {
        // Если количество команд до 300, то нет необходимости в объединении регулярок, так как это не даст сильного преимущества
        if (
            this.#commandGroupMode === 'no-group' ||
            (this.#commandGroupMode === 'auto' && this.#regExpCommandCount < 300)
        ) {
            return commandName;
        }
        if (!isRegexp) {
            this.#closeRegexpGroup();
            return null;
        }
        if (!isRegexLikelySafe(slots.join('|'), false, flags)) {
            this.#closeRegexpGroup();
            return commandName;
        }
        const body = groupSlotsSource(slots, flags);
        if (body === null) {
            this.#closeRegexpGroup();
            return commandName;
        }
        // Группа компилируется с одним набором флагов: команда с другими
        // флагами открывает новую группу, иначе склейка изменила бы её семантику.
        if (this.#openGroup && (this.#openGroup.flags ?? 'ium') !== flags) {
            this.#closeRegexpGroup();
        }
        if (this.#openGroup) {
            const groupData = this.#openGroup;
            const state = getGroupState(groupData, flags);
            const groupName = groupData.commands[0];
            if (!groupName) {
                this.#openGroup = null;
                return this.#addRegexpInGroup(commandName, slots, isRegexp, flags);
            }
            // В среднем 9 символов резервируется под стандартный шаблон группы.
            // Позволяет примерно 60 команд с регулярками при суммарной длине шаблонов до 850 символов
            if (state.regLength >= 60 || state.regExpSize > 850) {
                // Лимит группы исчерпан: команда открывает новую группу. Старую
                // закрываем, чтобы после отдельной команды нельзя было дописать
                // в неё следующий паттерн — это нарушило бы порядок приоритета.
                this.#closeRegexpGroup();
                return this.#startRegexpGroup(commandName, body, slots.length, flags);
            }
            const append = this.#buildGroupPatternAppend(state, body);
            if (!tryCompileRegExp(append.pattern, flags)) {
                this.#logGroupCompileFailure(commandName);
                this.#closeRegexpGroup();
                return commandName;
            }
            if (state.butchRegexp.length === 1 && groupName !== commandName) {
                const command = this.commands.get(groupName);
                if (command) {
                    // exactOptionalPropertyTypes: убираем поле целиком, а не
                    // присваиваем undefined.
                    delete command.regExp;
                    command.isRegExpString = false;
                    this.commands.set(groupName, command);
                }
            }
            groupData.commands.push(commandName);
            state.automatic &&= this.#commandGroupMode === 'auto';
            this.#commitGroupPattern(
                groupData,
                state,
                append,
                flags,
                this.regexpGroup.size < MAX_COUNT_FOR_GROUP,
            );
            state.regLength += slots.length;
            this.regexpGroup.set(groupName, groupData);
            return groupName;
        }
        return this.#startRegexpGroup(commandName, body, slots.length, flags);
    }

    /**
     * Ищет группу, в которой состоит команда, и сразу убирает старый ключ карты.
     * @param commandName Имя команды
     * @param command Запись команды (может отсутствовать)
     * @returns Данные группы и удалённый ключ карты (если найдены)
     */
    #takeCommandGroup(
        commandName: string,
        command: ICommandParam | undefined,
    ): { groupData?: IGroupData; groupKey?: string } {
        const ownGroup = this.regexpGroup.get(commandName);
        if (ownGroup) {
            this.regexpGroup.delete(commandName);
            return { groupData: ownGroup, groupKey: commandName };
        }
        const memberKey = command?.__$groupName;
        if (!memberKey) {
            return {};
        }
        const memberGroup = this.regexpGroup.get(memberKey);
        if (!memberGroup) {
            return {};
        }
        return { groupData: memberGroup, groupKey: memberKey };
    }

    #removeRegexpInGroup(commandName: string): void {
        const command = this.commands.get(commandName);
        const { groupData, groupKey } = this.#takeCommandGroup(commandName, command);
        if (!groupData) {
            if (command?.__$groupName) {
                delete command.__$groupName;
            }
            return;
        }
        const oldState = getGroupState(groupData, groupData.flags ?? 'ium');
        const flags = groupData.flags ?? oldState.flags ?? 'ium';
        clearGroupCompileTimer(oldState);
        if (groupKey && this.regexpGroup.has(groupKey)) {
            this.regexpGroup.delete(groupKey);
        }
        const newCommands = groupData.commands.filter(
            (name) => name !== commandName && this.commands.has(name),
        );
        if (command?.__$groupName) {
            delete command.__$groupName;
        }
        if (newCommands.length === 0) {
            if (this.#openGroup === groupData) {
                this.#openGroup = null;
            }
            return;
        }
        if (newCommands.length === 1) {
            // Оставшаяся одна команда не нужна как группа: возвращаем ей
            // собственное выражение, чтобы поиск шёл быстрым путём.
            this.#dissolveSingleGroup(groupData, newCommands[0] as string, flags);
            return;
        }
        const rebuild = this.#buildGroupRebuild(newCommands, flags);
        if (!rebuild || !tryCompileRegExp(rebuild.pattern, flags, this.getCustomRegExp())) {
            this.logError(
                `Группа регулярных выражений: не удалось пересобрать выражение после удаления команды "${commandName}" — команды переведены на отдельные выражения.`,
                {},
            );
            this.#dissolveGroup(groupData, newCommands);
            return;
        }
        this.#applyGroupRebuild(groupData, oldState, newCommands, rebuild, flags);
    }

    /**
     * Строит паттерны группы заново по текущим слотам её участников.
     * @param commandNames Живые команды группы
     * @param flags Флаги группы
     * @returns Паттерны, итоговый паттерн и метрики или null, если паттернов нет
     */
    #buildGroupRebuild(
        commandNames: string[],
        flags: string,
    ): {
        patterns: string[];
        pattern: string;
        regLength: number;
        regExpSize: number;
    } | null {
        const patterns: string[] = [];
        let regLength = 0;
        let regExpSize = 0;
        for (const name of commandNames) {
            const member = this.commands.get(name);
            if (!member) {
                continue;
            }
            const memberSlots = member.slots ?? [];
            const body = groupSlotsSource(memberSlots, flags);
            if (body === null) {
                return null;
            }
            const pat = `(?<_${patterns.length}>${body})`;
            patterns.push(pat);
            regLength += memberSlots.length;
            regExpSize += pat.length;
        }
        if (patterns.length === 0) {
            return null;
        }
        return { patterns, pattern: patterns.join('|'), regLength, regExpSize };
    }

    /**
     * Применяет пересобранную группу на месте: обновляет паттерны, состояние,
     * ссылки участников и ключ карты по новому хосту.
     * @param groupData Данные группы
     * @param state Служебное состояние группы
     * @param commandNames Живые команды группы
     * @param rebuild Результат #buildGroupRebuild
     * @param flags Флаги склейки
     */
    #applyGroupRebuild(
        groupData: IGroupData,
        state: IGroupState,
        commandNames: string[],
        rebuild: { patterns: string[]; pattern: string; regLength: number; regExpSize: number },
        flags: string,
    ): void {
        const newHost = commandNames[0] as string;
        // Группа мутируется на месте: открытая ссылка #openGroup и замыкания
        // отложенной компиляции остаются согласованными с новой нумерацией _0.._N.
        groupData.commands = commandNames;
        groupData.regExp = rebuild.pattern;
        groupData.flags = flags;
        state.butchRegexp = rebuild.patterns;
        state.regLength = rebuild.regLength;
        state.regExpSize = rebuild.regExpSize;
        state.flags = flags;
        state.compileTimer = undefined;
        for (const name of commandNames) {
            const member = this.commands.get(name);
            if (!member) {
                continue;
            }
            member.__$groupName = newHost;
            this.commands.set(name, member);
        }
        if (this.regexpGroup.size < MAX_COUNT_FOR_GROUP) {
            this.#scheduleGroupCompile(groupData);
        }
        this.regexpGroup.set(newHost, groupData);
    }

    /**
     * Возвращает одиночной команде собственное скомпилированное выражение.
     * @param groupData Данные распускаемой группы
     * @param commandName Имя команды
     * @param flags Флаги группы
     */
    #dissolveSingleGroup(groupData: IGroupData, commandName: string, flags: string): void {
        if (this.#openGroup === groupData) {
            this.#openGroup = null;
        }
        groupData.commands = [];
        const member = this.commands.get(commandName);
        if (!member) {
            return;
        }
        delete member.__$groupName;
        const memberFlags = flags;
        const own = tryCompileRegExp(member.slots ?? [], memberFlags, this.getCustomRegExp());
        if (own) {
            own.test('__umbot_testing');
            own.test('');
            member.regExp = own;
            member.isRegExpString = true;
        }
        this.commands.set(commandName, member);
    }

    /**
     * Распускает группу на отдельные команды (аварийный путь, если склейка
     * после удаления перестала компилироваться).
     * @param groupData Данные распускаемой группы
     * @param commandNames Команды группы
     */
    #dissolveGroup(groupData: IGroupData, commandNames: string[]): void {
        if (this.#openGroup === groupData) {
            this.#openGroup = null;
        }
        groupData.commands = [];
        groupData.regExp = null;
        clearGroupCompileTimer(getGroupState(groupData, groupData.flags ?? 'ium'));
        const memberFlags = groupData.flags ?? 'ium';
        let standaloneCount = 0;
        for (const name of commandNames) {
            const member = this.commands.get(name);
            if (!member) {
                continue;
            }
            delete member.__$groupName;
            const own = tryCompileRegExp(member.slots ?? [], memberFlags, this.getCustomRegExp());
            if (own) {
                own.test('__umbot_testing');
                own.test('');
                member.regExp = own;
                member.isRegExpString = true;
                standaloneCount++;
            }
            this.commands.set(name, member);
        }
        this.#regExpCommandCount += Math.max(0, standaloneCount - 1);
    }

    /**
     * Убирает прошлую регистрацию команды перед полной перезаписью.
     * @param commandName Имя команды
     * @param previous Предыдущая запись команды
     * @returns Прежние строковые слоты для пересборки точного индекса или null
     */
    #forgetPreviousCommand(commandName: string, previous: ICommandParam): string[] | null {
        this.logWarn(
            `Команда с названием "${commandName === FALLBACK_COMMAND ? '* (fallback command)' : commandName}" уже создавалась ранее. Ранее созданная команда будет перезаписана. Рекомендуется проверить корректность регистрации команды`,
        );
        if (commandName === FALLBACK_COMMAND) {
            return null;
        }
        // Перезапись полная: старые слоты не должны срабатывать (иначе фраза
        // из прежней регистрации продолжала бы вызывать команду). Запись в Map
        // остаётся на месте — приоритет команды не меняется.
        const overwritten = this.#collectStringSlots(previous.slots, previous.isPattern);
        this.#forgetCommand(commandName, previous);
        return overwritten;
    }

    /**
     * Добавляет команду для обработки пользовательских запросов
     *
     * ⚙️ Оптимизация: при регистрации более 300 команд с регулярными выражениями
     * фреймворк автоматически объединяет их в группы для повышения производительности.
     *
     * @param {string} commandName - Уникальный идентификатор команды
     * @param {TSlots} slots - Триггеры для активации команды
     *   - Если элемент — строка → ищется как подстрока (`text.includes(...)`).
     *   - Если элемент — RegExp → проверяется как регулярное выражение (`.test(text)`).
     *   - При `isPattern = true` строковые слоты компилируются в одно объединённое
     *     регулярное выражение с флагом `ium`.
     *   - При `isPattern = false` каждый элемент обрабатывается по своему типу:
     *        - string → как литерал (поиск подстроки),
     *        - RegExp → как регулярное выражение
     *   - Если ВСЕ слоты — готовые RegExp, isPattern для строк не применяется
     *     (строк нет) и команда трактуется как pattern. Без явного isPattern
     *     слоты склеиваются с их собственными (общими) флагами, а не с `ium`;
     *     слоты с разными флагами проверяются по отдельности.
     * @param {ICommandParam['cb']} cb - Функция-обработчик команды
     * @param {boolean} isPattern - Использовать регулярные выражения (по умолчанию false)
     * @param {boolean} isExact - Срабатывать только на текст, равный слоту, а не на подстроку
     *   (так регистрирует действия кнопок `bot.addAction`; по умолчанию false)
     *
     * @example
     * Простая команда со словами:
     * ```ts
     * commandReg.addCommand(
     *   'greeting',
     *   ['привет', 'здравствуй'],
     *   (cmd, ctrl) => {
     *     if (ctrl) ctrl.text = 'Здравствуйте!';
     *   }
     * );
     * ```
     *
     * @example
     * Команда с регулярными выражениями:
     * ```ts
     * // Обработка чисел от 1 до 999
     * commandReg.addCommand(
     *   'number',
     *   ['\\b([1-9]|[1-9][0-9]|[1-9][0-9][0-9])\\b'],
     *   (cmd, ctrl) => {
     *     if (ctrl) ctrl.text = `Вы ввели число: ${cmd}`;
     *   },
     *   true  // включаем поддержку регулярных выражений
     * );
     * ```
     *
     * @example
     * Команда с доступом к состоянию:
     * ```ts
     * commandReg.addCommand(
     *   'stats',
     *   ['статистика'],
     *   async (cmd, ctrl) => {
     *     if (ctrl) {
     *       // Доступ к пользовательским данным
     *       const visits = ctrl.userData?.visits || 0;
     *       ctrl.text = `Вы использовали приложение ${visits} раз`;
     *
     *       // Доступ к кнопкам и другим UI элементам
     *       ctrl.buttons
     *         .addBtn('Сбросить статистику')
     *         .addBtn('Закрыть');
     *     }
     *   }
     * );
     * ```
     *
     * @remarks
     * Поиск команд оптимизирован:
     * 1. Сначала проверяется точное совпадение
     * 2. Если точного совпадения нет — выполняется последовательный перебор
     *
     * При регистрации более 300 команд с регулярными выражениями
     * фреймворк автоматически объединяет их в группы для повышения производительности.
     *
     * При isPattern=true используются регулярные выражения JavaScript
     * В callback доступен весь функционал BotController
     * Можно использовать async функции в callback
     */
    public addCommand<TBotController extends BotController = BotController>(
        commandName: string,
        slots: TSlots,
        cb: ICommandParam<TBotController>['cb'],
        isPattern: boolean = false,
        isExact: boolean = false,
    ): void {
        const previous = this.commands.get(commandName);
        const overwrittenStringSlots = previous
            ? this.#forgetPreviousCommand(commandName, previous)
            : null;
        if (commandName === FALLBACK_COMMAND) {
            this.commands.set(commandName, {
                isPattern: false,
                cb: cb as ICommandParam['cb'],
                isRegExpString: false,
                __$groupName: commandName,
            });
            this.#markDirty();
            return;
        }

        const size = this.commands.size;
        if (LIMIT_COMMANDS.includes(size)) {
            this.logWarn(
                `Задано ${this.commands.size} команд, скорее всего команды задаются через цикл, который возможно отработал некорректно. Проверьте корректность работы приложения, а также корректность добавленных команд.`,
            );
        }

        const isPatternCommand = isPattern || this.#isAllRegExpSlots(slots);
        let correctSlots: TSlots = this.strictMode ? [] : slots;
        let regExp: RegExp | undefined;
        let groupName: string | null | undefined;
        if (isPatternCommand) {
            // Перерегистрированная команда сохраняет старую позицию в Map:
            // открытая группа содержит команды, зарегистрированные позже неё,
            // а добавление такой команды в группу нарушило бы порядок приоритета.
            if (previous && this.#openGroup) {
                this.#closeRegexpGroup();
            }
            ({ correctSlots, regExp, groupName } = this.#registerPatternSlots(
                commandName,
                slots,
                isPattern,
            ));
            if (previous && groupName === commandName) {
                // Новая группа из одной перерегистрированной команды не должна
                // принимать следующие команды: они зарегистрированы после неё
                // и отделены от неё существующими командами реестра.
                this.#closeRegexpGroup();
            }
        } else {
            this.#addRegexpInGroup(commandName, correctSlots, false);
            this.#registerPlainSlots(commandName, slots, correctSlots);
        }
        if (correctSlots.length) {
            const commandParam = this.#buildCommandParam(
                correctSlots,
                isPatternCommand,
                cb,
                regExp,
                groupName,
                isExact,
                isPattern,
            );
            this.commands.set(commandName, commandParam);
            if (overwrittenStringSlots) {
                // Перерегистрация могла освободить старые слоты и занять новые:
                // пересобираем индекс затронутых слотов в порядке регистрации команд.
                this.#rebuildExactSlots(
                    new Set([
                        ...overwrittenStringSlots,
                        ...this.#collectStringSlots(commandParam.slots, isPatternCommand),
                    ]),
                );
            }
            this.#markDirty();
        } else if (previous) {
            // Все новые слоты отклонены (strictMode) — у прежней записи рабочих
            // слотов не осталось, она удаляется.
            this.commands.delete(commandName);
            if (overwrittenStringSlots) {
                this.#rebuildExactSlots(new Set(overwrittenStringSlots));
            }
            this.#markDirty();
            this.logWarn(
                `Команда "${commandName}" удалена: после повторной регистрации не осталось ни одного допустимого слота, поэтому она не будет вызываться.`,
            );
        } else {
            this.logWarn(
                `Команда "${commandName}" не зарегистрирована: у неё нет ни одного слота, поэтому она никогда не сработает. Добавьте слоты или зарегистрируйте fallback-команду "*".`,
            );
        }
    }

    /**
     * Регистрирует слоты обычной команды: в strictMode оставляет только безопасные регулярки,
     * строки заносит в индекс точных совпадений и предупреждает о строках с заглавными буквами.
     * @param commandName Имя команды
     * @param slots Слоты команды
     * @param correctSlots Принятые слоты (в strictMode заполняются здесь)
     */
    #registerPlainSlots(commandName: string, slots: TSlots, correctSlots: TSlots): void {
        let upperSlots: string[] | undefined;
        for (const slot of slots) {
            if (!slot) {
                continue;
            }
            if (isRegex(slot)) {
                const res = this.isDangerRegex(slot);
                if (res.status && this.strictMode) {
                    correctSlots.push(slot);
                }
                continue;
            }
            if (this.strictMode) {
                correctSlots.push(slot);
            }
            if (slot !== slot.toLowerCase()) {
                (upperSlots ??= []).push(slot);
            }
            this.#indexExactSlot(slot, commandName);
        }
        if (upperSlots) {
            // Слот не меняется: команда, которая раньше молча не срабатывала, не начинает
            // перехватывать реплики у команд, зарегистрированных позже.
            this.logWarn(
                `Команда "${commandName}": слоты ${upperSlots.map((s) => `"${s}"`).join(', ')} содержат заглавные буквы и не сработают — реплика пользователя сравнивается в нижнем регистре. Укажите слоты строчными: ${upperSlots.map((s) => `"${s.toLowerCase()}"`).join(', ')}.`,
            );
        }
    }

    /**
     * Отбрасывает слоты, из которых не собирается одно выражение с остальными
     * (например, дублирующиеся имена capture-групп). Проверка идёт фактической
     * склейкой тем же конструктором, что и регистрация.
     * @param slots Слоты после isDangerRegex
     * @param flags Флаги склейки
     * @returns Слоты, для которых объединённое выражение компилируется
     */
    #filterCompilableSlots(slots: TSlots, flags: string): TSlots {
        // Готовые RegExp уже валидны по отдельности. Если и вся группа компилируется,
        // незачем пересобирать каждый её префикс.
        if (slots.length > 1 && this.#isAllRegExpSlots(slots) && tryCompileRegExp(slots, flags)) {
            return slots;
        }
        const accepted: TSlots = [];
        for (const slot of slots) {
            accepted.push(slot);
            if (!tryCompileRegExp(accepted, flags)) {
                accepted.pop();
                this.logError(
                    `Найдено некомпилируемое регулярное выражение или конфликт имён групп: ${typeof slot === 'string' ? slot : slot.source}. Слот отключён.`,
                    {},
                );
            }
        }
        return accepted;
    }

    /**
     * Регистрирует слоты pattern-команды: отбрасывает небезопасные (strictMode),
     * включает команду в группу регулярок и компилирует объединённое выражение.
     *
     * Явный isPattern объединяет несколько слотов с ium. Единственный RegExp
     * компилируется со своими флагами и в группе, и отдельно (см. getRegExp).
     *
     * @param commandName Имя команды
     * @param slots Слоты команды
     * @param isPattern Явный режим регулярных выражений
     * @returns Безопасные слоты, скомпилированное выражение и имя группы
     */
    #registerPatternSlots(
        commandName: string,
        slots: TSlots,
        isPattern: boolean,
    ): { correctSlots: TSlots; regExp: RegExp | undefined; groupName: string | null | undefined } {
        let correctSlots = this.isDangerRegex(slots).slots;
        let flags = isPattern ? 'ium' : this.#getCommonFlags(correctSlots);
        if (flags === null) {
            // Флаги слотов различаются — одним выражением их не выразить:
            // слоты проверяются по отдельности, каждый со своими флагами.
            this.#addRegexpInGroup(commandName, correctSlots, false);
            return { correctSlots, regExp: undefined, groupName: undefined };
        }
        correctSlots = this.#filterCompilableSlots(correctSlots, flags);
        if (isPattern && correctSlots.length === 1 && isRegex(correctSlots[0])) {
            flags = correctSlots[0].flags.replace(/[gy]/g, '');
        }
        if (!correctSlots.length) {
            return { correctSlots, regExp: undefined, groupName: undefined };
        }
        const groupName = this.#addRegexpInGroup(commandName, correctSlots, true, flags);
        if (groupName !== commandName) {
            return { correctSlots, regExp: undefined, groupName };
        }
        this.#regExpCommandCount++;
        return {
            correctSlots,
            regExp: this.#compileStandaloneRegExp(correctSlots, flags),
            groupName,
        };
    }

    /**
     * Компилирует отдельное выражение команды в пределах лимита активных регулярок.
     * @param slots Слоты команды
     * @param flags Флаги склейки
     * @returns Скомпилированное выражение или undefined при лимите/ошибке
     */
    #compileStandaloneRegExp(slots: TSlots, flags: string): RegExp | undefined {
        if (this.#regExpCommandCount >= MAX_COUNT_FOR_REG) {
            return undefined;
        }
        const compiled = tryCompileRegExp(slots, flags, this.getCustomRegExp());
        if (!compiled) {
            return undefined;
        }
        compiled.test('__umbot_testing');
        compiled.test('');
        return compiled;
    }

    /**
     * Проверяет, что ВСЕ слоты команды — готовые RegExp (строковых нет).
     *
     * Такая команда семантически эквивалентна isPattern: строк в слотах нет,
     * «строковая» интерпретация не нужна. Выделено из addCommand для
     * читаемости и снижения сложности метода.
     *
     * @param slots Слоты команды
     * @returns true, если массив непуст и каждый элемент — RegExp
     */
    #isAllRegExpSlots(slots: TSlots): boolean {
        if (slots.length === 0) {
            return false;
        }
        for (let i = 0; i < slots.length; i++) {
            const slot = slots[i];
            if (!slot || !isRegex(slot)) {
                return false;
            }
        }
        return true;
    }

    /**
     * Возвращает общие флаги RegExp-слотов (без stateful `g`/`y`) — с ними
     * объединение слотов в одно выражение не меняет семантику матчинга.
     * `RegExp.flags` всегда в каноническом порядке, поэтому достаточно
     * сравнения строк.
     *
     * @param slots Слоты команды (все — RegExp)
     * @returns Общие флаги или null, если флаги слотов различаются
     */
    #getCommonFlags(slots: TSlots): string | null {
        let common: string | null = null;
        for (let i = 0; i < slots.length; i++) {
            const slot = slots[i];
            if (!isRegex(slot)) {
                continue;
            }
            const flags = slot.flags.replace(/[gy]/g, '');
            if (common === null) {
                common = flags;
            } else if (common !== flags) {
                return null;
            }
        }
        return common ?? '';
    }

    /**
     * Собирает запись команды для реестра.
     *
     * exactOptionalPropertyTypes: опциональные поля (`regExp`, `__$groupName`,
     * `__$singleStatelessRegExp`) заполняются только реальными значениями,
     * без протаскивания undefined.
     *
     * @param slots Слоты команды после валидации ReDoS
     * @param isPattern Флаг регулярных выражений
     * @param cb Обработчик команды
     * @param regExp Скомпилированное выражение (если есть)
     * @param groupName Имя группы регулярок (если есть)
     * @param isExact Команда ищется только по точному совпадению (действия кнопок)
     * @param explicitPattern Явный флаг isPattern при регистрации
     * @returns Готовая запись ICommandParam
     */
    #buildCommandParam<TBotController extends BotController>(
        slots: TSlots,
        isPattern: boolean,
        cb: ICommandParam<TBotController>['cb'],
        regExp: RegExp | undefined,
        groupName: string | null | undefined,
        isExact: boolean,
        explicitPattern: boolean,
    ): ICommandParam {
        const commandParam: ICommandParam = {
            slots,
            isPattern,
            cb: cb as ICommandParam['cb'],
            isRegExpString: regExp !== undefined,
        };
        if (regExp !== undefined) {
            commandParam.regExp = regExp;
        }
        if (groupName !== undefined) {
            commandParam.__$groupName = groupName;
        }
        // Точная команда находится только по хэш-индексу точных совпадений.
        if (isExact && !isPattern) {
            commandParam.isExact = true;
        }
        const singleStatelessRegExp = this.#getSingleStatelessRegExp(slots);
        if (singleStatelessRegExp !== undefined) {
            commandParam.__$singleStatelessRegExp = singleStatelessRegExp;
        }
        // Явный isPattern с несколькими слотами компилируется с ium; RegExp-слоты
        // при проверке участника группы должны идти с теми же флагами.
        if (explicitPattern && slots.length > 1 && slots.some((slot) => isRegex(slot))) {
            commandParam.__$patternSlots = slots.map((slot) =>
                typeof slot === 'string' ? slot : slot.source,
            );
        }
        return commandParam;
    }

    /**
     * Вычисляет RegExp для быстрого пути поиска: команда с ровно одним слотом-RegExp
     * без stateful-флагов `g`/`y` и без кастомного движка может проверяться
     * прямым `.test` в горячем цикле, минуя обёртку Text.isSayText.
     *
     * Наличие движка проверяем по plugins.regExp напрямую, без вызова
     * getCustomRegExp(): у плагина-функции могут быть сайд-эффекты.
     * При установленном re2 слот один раз пересобирается через него
     * (getRegExpOrSelf) — быстрый путь не должен обходить безопасный движок.
     *
     * @param slots Слоты команды после валидации ReDoS
     * @returns Готовый к прямому тесту RegExp или undefined, если условия не выполнены
     */
    #getSingleStatelessRegExp(slots: TSlots): RegExp | undefined {
        const slot = slots[0];
        if (
            !this.plugins.regExp &&
            slots.length === 1 &&
            isRegex(slot) &&
            !slot.global &&
            !slot.sticky
        ) {
            return __$usedRe2 ? getRegExpOrSelf(slot) : slot;
        }
        return undefined;
    }

    /**
     * Возвращает строковые слоты команды — ключи точного индекса.
     * @param slots Слоты команды
     * @returns Строковые слоты
     */
    #collectStringSlots(slots: TSlots | undefined, isPattern: boolean = false): string[] {
        const result: string[] = [];
        if (!slots || isPattern) {
            return result;
        }
        for (const slot of slots) {
            if (typeof slot === 'string' && slot !== '') {
                result.push(slot);
            }
        }
        return result;
    }

    /**
     * Добавляет команду в очередь точного совпадения для строкового слота.
     * Первая зарегистрированная команда становится победителем, последующие
     * слоты-дубли попадают в теневую очередь и получают слот после её удаления.
     * @param slot Строковый слот
     * @param commandName Имя команды
     */
    #indexExactSlot(slot: string, commandName: string): void {
        const winner = this.#exactMatchMap.get(slot);
        if (winner === undefined) {
            this.#addExactSlot(slot, commandName);
            return;
        }
        if (winner === commandName) {
            return;
        }
        const shadow = (this.#exactMatchShadow ??= new Map());
        let list = shadow.get(slot);
        if (!list) {
            list = [];
            shadow.set(slot, list);
        }
        if (!list.includes(commandName)) {
            list.push(commandName);
        }
    }

    /**
     * Передаёт exact-слот следующей живой команде из теневого списка.
     * @param slot Строковый слот
     * @param commandName Имя удаляемой команды
     * @param shadow Карта теневых списков
     * @returns true, если найден и назначен следующий владелец
     */
    #promoteExactShadow(slot: string, commandName: string, shadow: Map<string, string[]>): boolean {
        const list = shadow.get(slot);
        if (!list) {
            return false;
        }
        while (list.length > 0) {
            const next = list.shift() as string;
            if (next !== commandName && this.commands.has(next)) {
                this.#exactMatchMap.set(slot, next);
                if (list.length === 0) {
                    shadow.delete(slot);
                    if (shadow.size === 0) {
                        this.#exactMatchShadow = null;
                    }
                }
                return true;
            }
        }
        shadow.delete(slot);
        if (shadow.size === 0) {
            this.#exactMatchShadow = null;
        }
        return false;
    }

    /**
     * Убирает команду из точного индекса слота и передаёт слот следующей
     * зарегистрированной команде с тем же слотом.
     * @param slot Строковый слот
     * @param commandName Имя удаляемой команды
     */
    #removeExactSlotOwner(slot: string, commandName: string): void {
        const winner = this.#exactMatchMap.get(slot);
        const shadow = this.#exactMatchShadow;
        if (winner === commandName) {
            if (shadow && this.#promoteExactShadow(slot, commandName, shadow)) {
                return;
            }
            this.#deleteExactSlot(slot);
            return;
        }
        if (!shadow) {
            return;
        }
        const list = shadow.get(slot);
        if (!list) {
            return;
        }
        const next = list.filter((name) => name !== commandName);
        if (next.length > 0) {
            shadow.set(slot, next);
        } else {
            shadow.delete(slot);
            if (shadow.size === 0) {
                this.#exactMatchShadow = null;
            }
        }
    }

    /**
     * Пересобирает точный индекс затронутых слотов в порядке регистрации команд.
     * Нужен только при перерегистрации существующей команды: Map сохраняет её
     * исходную позицию, и победителем остаётся самая ранняя команда со слотом.
     * @param slots Строковые слоты, индекс которых нужно пересобрать
     */
    #rebuildExactSlots(slots: ReadonlySet<string>): void {
        if (slots.size === 0) {
            return;
        }
        for (const slot of slots) {
            this.#deleteExactSlot(slot);
            this.#exactMatchShadow?.delete(slot);
        }
        for (const [name, command] of this.commands) {
            if (command.isPattern) {
                continue;
            }
            for (const slot of this.#collectStringSlots(command.slots)) {
                if (!slots.has(slot)) {
                    continue;
                }
                const winner = this.#exactMatchMap.get(slot);
                if (winner === undefined) {
                    this.#addExactSlot(slot, name);
                } else if (winner !== name) {
                    const shadow = (this.#exactMatchShadow ??= new Map());
                    let list = shadow.get(slot);
                    if (!list) {
                        list = [];
                        shadow.set(slot, list);
                    }
                    if (!list.includes(name)) {
                        list.push(name);
                    }
                }
            }
        }
        if (this.#exactMatchShadow?.size === 0) {
            this.#exactMatchShadow = null;
        }
    }

    /**
     * Убирает следы регистрации команды: счётчик регулярок, точные совпадения
     * её строковых слотов и участие в группе регулярок. Саму запись из
     * {@link commands} не удаляет (это решает вызывающий код).
     * @param commandName Имя команды
     * @param command Текущая запись команды
     */
    #forgetCommand(commandName: string, command: ICommandParam): void {
        if (command.isPattern) {
            // Счётчик считает самостоятельные выражения и группы, а не команды:
            // участник существующей группы отдельного выражения не создавал.
            const hostGroup = this.regexpGroup.get(commandName);
            if (hostGroup) {
                if (hostGroup.commands.length <= 1) {
                    this.#regExpCommandCount = Math.max(0, this.#regExpCommandCount - 1);
                }
            } else if (command.__$groupName) {
                const group = this.regexpGroup.get(command.__$groupName);
                if (!group || command.__$groupName === commandName) {
                    this.#regExpCommandCount = Math.max(0, this.#regExpCommandCount - 1);
                }
            } else if (command.regExp) {
                this.#regExpCommandCount = Math.max(0, this.#regExpCommandCount - 1);
            }
        }
        if (!command.isPattern) {
            for (const slot of command.slots ?? []) {
                if (!isRegex(slot)) {
                    this.#removeExactSlotOwner(slot, commandName);
                }
            }
        }
        this.#removeRegexpInGroup(commandName);
    }

    /**
     * Удаляет команду
     * @param commandName - Имя команды
     */
    public removeCommand(commandName: string): void {
        if (commandName === FALLBACK_COMMAND) {
            this.commands.delete(commandName);
            this.#markDirty();
            return;
        }
        const command = this.commands.get(commandName);
        if (command) {
            // Сначала убираем следы команды (группы, точные совпадения), пока
            // информация о ней доступна, и только потом саму команду.
            this.#forgetCommand(commandName, command);
            this.commands.delete(commandName);
        } else {
            // Команды нет в this.commands, но она могла остаться хостом группы
            this.#removeRegexpInGroup(commandName);
        }
        this.#markDirty();
    }

    /**
     * Удаляет все зарегистрированные команды
     * @param clearTextCache Очищать ли общий кэш строковых шаблонов процесса.
     *   `false` нужен `Bot.close()`, закрывающему только свой экземпляр: кэш
     *   разделяют все `Bot` в процессе.
     */
    public clearCommands(clearTextCache: boolean = true): void {
        this.commands.clear();
        this.#openGroup = null;
        this.#regExpCommandCount = 0;
        for (const groupData of this.regexpGroup.values()) {
            clearGroupCompileTimer(getGroupState(groupData, groupData.flags ?? 'ium'));
        }
        this.regexpGroup.clear();
        this.#exactMatchMap.clear();
        this.#exactSlotLengths.clear();
        this.#maxExactSlotLength = -1;
        this.#exactMatchShadow = null;
        // После очистки пересобирать нечего: отменяем отложенную сборку,
        // иначе таймер держал бы реестр (и AppContext) до своего срабатывания.
        if (this.#planTimer) {
            clearTimeout(this.#planTimer);
            this.#planTimer = undefined;
        }
        this.#commandsListDirty = true;
        this.#searchPlan = null;
        if (clearTextCache) {
            Text.clearCache();
        }
    }

    /**
     * Регистрирует обработчик для именованного шага диалога.
     *
     * Шаг — это часть **многошагового сценария** (например: "регистрация", "оформление заказа").
     * После вызова `ctx.thisIntentName = 'myStep'` в команде или другом шаге,
     * следующее сообщение пользователя будет обработано этим обработчиком.
     *
     * > 💡 Обработчик получает полный `BotController`, как и в командах:
     * > доступны `this.text`, `this.userData`, `this.buttons`, `this.thisIntentName` и т.д.
     *
     * @param stepName — Уникальное имя шага (например, `'enter_email'`).
     * @param handler — Функция, вызываемая при получении сообщения в этом шаге.
     * @returns Текущий экземпляр `CommandReg`.
     *
     * @example
     * ```ts
     * bot.addStep('confirm_age', (ctx) => {
     *   if (ctx.userCommand === 'да') {
     *     ctx.text = 'Отлично! Добро пожаловать.';
     *     ctx.thisIntentName = null; // завершаем сценарий
     *   } else {
     *     ctx.text = 'Извините, вход запрещён.';
     *     ctx.thisIntentName = 'goodbye'; // переходим к другому шагу
     *   }
     * });
     * ```
     */
    public addStep<TBotController extends BotController = BotController>(
        stepName: string,
        handler: IStepParam<TBotController>['cb'],
    ): this {
        this.steps.set(stepName, {
            stepName: stepName,
            cb: handler as IStepParam['cb'],
        });
        return this;
    }

    /**
     * Удаляет зарегистрированный шаг по имени.
     *
     * После удаления шаг больше не будет обрабатываться, даже если активен у пользователя.
     * (Рекомендуется завершать активные сценарии через `ctx.thisIntentName = null` перед удалением.)
     *
     * @param stepName — Имя шага для удаления.
     * @returns Текущий экземпляр `CommandReg`.
     */
    public removeStep(stepName: string): this {
        this.steps.delete(stepName);
        return this;
    }

    /**
     * Удаляет **все** зарегистрированные шаги.
     *
     * > ⚠️ Это **глобальная операция**: все сценарии станут недоступны.
     * > Используйте с осторожностью (например, при перезагрузке логики приложения).
     *
     * @returns Текущий экземпляр `CommandReg`.
     */
    public clearSteps(): this {
        this.steps.clear();
        return this;
    }

    /**
     * Добавленные событийные обработчики (`bot.addEvent`). Ключ — тип события.
     *
     * @internal Реестр принадлежит только {@link addEvent}/{@link removeEvent}/
     * {@link clearEvents}: внешние мутации рассинхронизируют `#hasEvents`, и
     * обработчики молча перестанут вызываться. Для чтения используйте
     * {@link events} и {@link hasEvents}.
     */
    #events: Map<TEventType, IEventParam['cb'][]> = new Map();

    /**
     * Быстрый флаг «есть хоть один событийный обработчик» для горячего пути run().
     * Поддерживается методами addEvent/removeEvent/clearEvents.
     */
    #hasEvents: boolean = false;

    /**
     * Зарегистрированные событийные обработчики (только чтение).
     *
     * Readonly-аксессор над внутренним реестром: Map не пересоздаётся, чтение
     * в горячем пути `BotController.#eventResolver` остаётся дешёвым. Мутации
     * извне запрещены — только через {@link addEvent}/{@link removeEvent}/{@link clearEvents}.
     */
    public get events(): ReadonlyMap<TEventType, IEventParam['cb'][]> {
        return this.#events;
    }

    /**
     * Флаг «есть хоть один событийный обработчик» (только чтение).
     *
     * Обновляется методами регистрации/очистки; прямое присваивание извне
     * невозможно, поэтому флаг не разъедется с реестром.
     */
    public get hasEvents(): boolean {
        return this.#hasEvents;
    }

    /**
     * Регистрирует обработчик универсального события платформы.
     *
     * Обработчики событий вызываются до поиска шагов и команд. На одно событие
     * можно зарегистрировать несколько обработчиков: они опрашиваются в порядке
     * регистрации, пока один не вернёт строку-ответ (цепочка останавливается).
     * Обработчик с `false` передаёт событие следующему обработчику; когда все
     * отказались — запрос уходит в обычный конвейер (шаг → команда → интент →
     * fallback).
     *
     * @param eventType Универсальный тип события (`'photo'`, `'callback'`, …)
     * @param cb Функция-обработчик; может вернуть строку (текст ответа) или
     *   `false` (событие «не мой» — обработка продолжится по обычному конвейеру)
     */
    public addEvent<TBotController extends BotController = BotController>(
        eventType: TEventType,
        cb: IEventParam<TBotController>['cb'],
    ): this {
        const handlers = this.#events.get(eventType);
        if (handlers) {
            handlers.push(cb as IEventParam['cb']);
        } else {
            this.#events.set(eventType, [cb as IEventParam['cb']]);
        }
        this.#hasEvents = true;
        return this;
    }

    /**
     * Удаляет все обработчики указанного события.
     *
     * @param eventType Тип события
     * @returns Текущий экземпляр `CommandReg`
     */
    public removeEvent(eventType: TEventType): this {
        this.#events.delete(eventType);
        this.#hasEvents = this.#events.size > 0;
        return this;
    }

    /**
     * Удаляет **все** зарегистрированные событийные обработчики.
     *
     * @returns Текущий экземпляр `CommandReg`
     */
    public clearEvents(): this {
        this.#events.clear();
        this.#hasEvents = false;
        return this;
    }
}
