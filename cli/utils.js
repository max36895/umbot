'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('node:child_process');
const { parseEnv } = require('node:util');

/** Таблица транслитерации кириллицы для имён пакетов, образов и функций. */
const CYRILLIC_TO_LATIN = Object.freeze({
    а: 'a',
    б: 'b',
    в: 'v',
    г: 'g',
    д: 'd',
    е: 'e',
    ё: 'e',
    ж: 'zh',
    з: 'z',
    и: 'i',
    й: 'y',
    к: 'k',
    л: 'l',
    м: 'm',
    н: 'n',
    о: 'o',
    п: 'p',
    р: 'r',
    с: 's',
    т: 't',
    у: 'u',
    ф: 'f',
    х: 'h',
    ц: 'c',
    ч: 'ch',
    ш: 'sh',
    щ: 'shch',
    ъ: '',
    ы: 'y',
    ь: '',
    э: 'e',
    ю: 'yu',
    я: 'ya',
});

/**
 * Готовит значение для строки .env: при необходимости заключает в кавычки,
 * чтобы `loadEnvFile` и `util.parseEnv` не приняли « #» за комментарий,
 * не обрезали пробелы и не сняли внешние кавычки.
 * @param {unknown} value Исходное значение
 * @returns {string} Значение для записи после знака «=»
 */
function formatEnvValue(value) {
    const clean = String(value ?? '').replace(/[\r\n\0]+/g, '');
    const needsQuotes = /#|^\s|\s$|^["'`]|["'`]$/.test(clean);
    if (!needsQuotes) {
        return clean;
    }
    if (!clean.includes('"')) {
        return `"${clean}"`;
    }
    if (!clean.includes("'")) {
        return `'${clean}'`;
    }
    if (!clean.includes('`')) return '`' + clean + '`';
    throw new Error('Значение .env невозможно записать без потерь: заняты все виды кавычек.');
}

/**
 * Строит валидный slug из произвольного имени проекта: транслитерирует
 * кириллицу, приводит к нижнему регистру и заменяет группы недопустимых
 * символов на разделитель. Подходит для имени npm-пакета, Docker-образа и
 * облачной функции.
 * @param {unknown} value Исходное имя
 * @param {{fallback?: string, separator?: '-' | '_'}} [options] Запасное имя и разделитель
 * @returns {string} валидный непустой slug
 */
function slugify(value, options = {}) {
    const separator = options.separator === '_' ? '_' : '-';
    const fallback = options.fallback || 'my-bot';
    const transliterated = Array.from(String(value ?? '').toLowerCase(), (char) => {
        return Object.hasOwn(CYRILLIC_TO_LATIN, char) ? CYRILLIC_TO_LATIN[char] : char;
    }).join('');
    const normalized = transliterated.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
    let slug = normalized
        .split(/[^a-z0-9]+/)
        .filter(Boolean)
        .join(separator)
        .slice(0, 200)
        .replace(new RegExp(`${separator === '-' ? '-' : '_'}+$`), '');
    if (!slug) {
        slug = fallback;
    }
    return slug;
}

/**
 * Проверяет, покрывает ли шаблон .gitignore путь env-файла.
 * Полный синтаксис разбирает git; запасной разбор понимает простые шаблоны
 * (имя файла, корневой якорь, путь с каталогом) и считает сомнительный шаблон
 * непокрытым.
 * @param {string} pattern Шаблон из .gitignore
 * @param {string} relativePath Путь env-файла относительно каталога .gitignore
 * @returns {boolean}
 */
function matchesEnvPattern(pattern, relativePath) {
    const normalized = relativePath.split(path.sep).join('/');
    const name = normalized.slice(normalized.lastIndexOf('/') + 1);
    const anchored = pattern.startsWith('/');
    const clean = anchored ? pattern.slice(1) : pattern;
    if (!clean) {
        return false;
    }
    if (clean.includes('/')) {
        return clean === normalized;
    }
    if (anchored) {
        return normalized === clean;
    }
    if (clean === name) {
        return true;
    }
    if (clean === '.env*' && name.startsWith('.env')) {
        return true;
    }
    return clean === '*.env' && name.endsWith('.env');
}

/**
 * Проверяет, что env-файл указан в .gitignore проекта.
 *
 * Спрашивает git: в шаблонах gitignore сложные правила (`!`, `**`, вложенные
 * пути), и `.env.*` не покрывает `.env`. Без git или вне репозитория действует
 * консервативный разбор: сомнительный шаблон считается непокрытым, чтобы
 * предупреждение о секрете не пропало.
 * @param {string} envPath Путь к env-файлу
 * @param {string} [cwd] Каталог проекта
 * @returns {boolean} true, если файл игнорируется
 */
function isEnvIgnored(envPath, cwd) {
    const baseDir = cwd === undefined ? process.cwd() : path.resolve(cwd);
    const absolute = path.resolve(baseDir, envPath);
    const dir = path.dirname(absolute);
    // Явный cwd задаёт проект; без него абсолютный путь проверяется в своём
    // каталоге, чтобы чужой родительский .gitignore не решил судьбу секрета.
    const project = cwd === undefined && path.isAbsolute(envPath) ? dir : baseDir;
    // Граница поиска — каталог проекта, чтобы git не поднялся к чужому
    // родительскому репозиторию, но увидел корневой .git для вложенного файла.
    const boundary = isInsidePath(project, dir) ? project : dir;
    const repoRoot = findGitRoot(dir, boundary);
    if (repoRoot !== null) {
        const git = spawnSync(
            'git',
            ['check-ignore', '--quiet', '--', path.relative(repoRoot, absolute)],
            {
                cwd: repoRoot,
                stdio: 'ignore',
                windowsHide: true,
            },
        );
        if (git.status === 0) {
            return true;
        }
        if (git.status === 1) {
            return false;
        }
    }
    return isEnvIgnoredByPattern(boundary, dir, absolute);
}

/**
 * Проверяет, что путь находится внутри каталога (включая сам каталог).
 * @param {string} parent Родительский каталог
 * @param {string} child Проверяемый путь
 * @returns {boolean} true, если child не выходит за пределы parent
 */
function isInsidePath(parent, child) {
    const relative = path.relative(parent, child);
    return (
        relative === '' ||
        (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
    );
}

/**
 * Ищет ближайший git-репозиторий от каталога вверх до границы проекта.
 * @param {string} dir Каталог файла
 * @param {string} boundary Корень проекта (не выше него)
 * @returns {string|null} Каталог с .git или null
 */
function findGitRoot(dir, boundary) {
    let current = path.resolve(dir);
    const stop = path.resolve(boundary);
    for (;;) {
        if (fs.existsSync(path.join(current, '.git'))) {
            return current;
        }
        if (samePath(current, stop)) {
            return null;
        }
        const parent = path.dirname(current);
        if (samePath(parent, current)) {
            return null;
        }
        current = parent;
    }
}

/**
 * Сравнивает пути с учётом регистронезависимой файловой системы Windows.
 * @param {string} a Первый путь
 * @param {string} b Второй путь
 * @returns {boolean} true, если это один и тот же путь
 */
function samePath(a, b) {
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * Каталоги от корня проекта до каталога файла включительно — для правил
 * .gitignore на каждом уровне вложенности.
 * @param {string} root Корень проекта
 * @param {string} dir Каталог файла
 * @returns {string[]} Каталоги от корня к файлу
 */
function gitignoreDirs(root, dir) {
    const dirs = [];
    const stop = path.resolve(root);
    let current = path.resolve(dir);
    for (;;) {
        dirs.push(current);
        if (samePath(current, stop)) {
            break;
        }
        const parent = path.dirname(current);
        if (samePath(parent, current) || !isInsidePath(stop, parent)) {
            break;
        }
        current = parent;
    }
    return dirs.reverse();
}

/**
 * Разбор .gitignore без git: учитывает правила от корня проекта до каталога
 * файла и negated-правила в порядке объявления.
 * @param {string} root Корень проекта
 * @param {string} dir Каталог env-файла
 * @param {string} absolute Путь env-файла
 * @returns {boolean} true, если файл покрыт шаблоном
 */
function isEnvIgnoredByPattern(root, dir, absolute) {
    const target = path.resolve(absolute);
    let ignored = false;
    for (const base of gitignoreDirs(root, dir)) {
        const gitignore = path.join(base, '.gitignore');
        if (!fs.existsSync(gitignore)) {
            continue;
        }
        const relativePath = path.relative(base, target);
        for (const line of fs.readFileSync(gitignore, 'utf8').split(/\r?\n/)) {
            const pattern = line.trim();
            if (!pattern || pattern.startsWith('#')) {
                continue;
            }
            const negated = pattern.startsWith('!');
            const value = negated ? pattern.slice(1).trim() : pattern;
            if (matchesEnvPattern(value, relativePath)) {
                ignored = !negated;
            }
        }
    }
    return ignored;
}

/**
 * Метод используется для проверки существования файла.
 * statSync, а не lstatSync: симлинк на пользовательский файл не должен обходить
 * проверку «случайно не заменить файл» (та же причина, что у isDir).
 * @param file
 * @returns {boolean}
 */
function isFile(file) {
    try {
        const stat = fs.statSync(file);
        return stat.isFile();
    } catch {
        return false;
    }
}

/**
 * Метод используется для проверки существования папки.
 * statSync, а не lstatSync: симлинк/junction на папку должен считаться папкой —
 * иначе проверка непустоты выхода обходит ссылку и генератор молча
 * перезаписывает чужой проект без --force (контракт «Output safety»).
 * @param file
 * @returns {boolean}
 */
function isDir(file) {
    try {
        const stat = fs.statSync(file);
        return stat.isDirectory();
    } catch {
        return false;
    }
}

/**
 * Проверяет ссылку, не переходя по ней: dangling-симлинк тоже считается ссылкой
 * (existsSync его не видит, а запись по ссылке создаст файл за пределами проекта).
 * @param file Путь
 * @returns {boolean} true для символической ссылки/junction
 */
function isSymlink(file) {
    try {
        const stat = fs.lstatSync(file, { throwIfNoEntry: false });
        if (!stat) {
            return false;
        }
        if (stat.isSymbolicLink()) {
            return true;
        }
        // Node 20 на Windows не считает некоторые junction ссылкой в lstat:
        // канонический путь такой папки уходит из канонического родителя.
        if (process.platform !== 'win32' || !stat.isDirectory()) {
            return false;
        }
        const absolute = path.resolve(file);
        const expected = path.join(
            fs.realpathSync.native(path.dirname(absolute)),
            path.basename(absolute),
        );
        const real = fs.realpathSync.native(absolute);
        // Регистр на Windows пути не различает.
        return real.toLowerCase() !== expected.toLowerCase();
    } catch {
        return false;
    }
}

/**
 * Проверяет, что запись в target не уйдёт из root через ссылку.
 *
 * Проверяется ближайший существующий родитель: если это junction/симлинк наружу,
 * realpath окажется вне root. Сам target не должен быть ссылкой — иначе запись
 * создаст файл по её цели.
 * @param {string} root Корень проекта (существующая папка)
 * @param {string} target Путь создаваемого файла или папки
 * @returns {void}
 * @throws {Error} если путь выходит за пределы root или является ссылкой
 */
function assertSafeTarget(root, target) {
    const absolute = path.resolve(target);
    if (isSymlink(absolute)) {
        throw new Error(`Путь "${target}" является символической ссылкой — запись отклонена.`);
    }
    // Ближайший существующий путь: сам target (для существующей папки) или
    // его родитель (для нового файла). Проверка родителя у существующей папки
    // ложно отклоняла бы сам корень проекта.
    let existing = absolute;
    while (!fs.existsSync(existing)) {
        const parent = path.dirname(existing);
        if (parent === existing) {
            break;
        }
        existing = parent;
    }
    // native: Node 20 на Windows не разрешает junction обычным realpath.
    const rootReal = fs.realpathSync.native(root);
    const existingReal = fs.realpathSync.native(existing);
    const relative = path.relative(rootReal, existingReal);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        throw new Error(`Путь "${target}" выходит за пределы "${root}" через ссылку.`);
    }
}

/**
 * Создаёт папку внутри корня проекта, не проходя по ссылкам наружу.
 * @param {string} root Корень проекта
 * @param {string} dir Создаваемая папка
 * @returns {void}
 */
function ensureDir(root, dir) {
    assertSafeTarget(root, dir);
    fs.mkdirSync(dir, { recursive: true });
    // Повторная проверка после mkdir: ссылка, появившаяся между проверками,
    // не должна пропустить запись файлов наружу.
    assertSafeTarget(root, dir);
}

/**
 * Записывает файл внутри корня проекта с защитой от symlink/junction.
 * @param {string} root Корень проекта
 * @param {string} file Путь файла
 * @param {string} content Содержимое
 * @returns {void}
 */
function writeProjectFile(root, file, content) {
    const absolute = path.resolve(file);
    assertSafeTarget(root, absolute);
    const dir = path.dirname(absolute);
    // Корень — граница проекта: если пользователь сам передал ссылку как путь
    // проекта, запись внутри неё разрешена; проверять её как внутреннюю нельзя.
    if (dir !== path.resolve(root)) {
        ensureDir(root, dir);
    }
    fs.writeFileSync(absolute, content);
}

/**
 * Метод используется для чтения содержимого файла.
 * @param fileName
 * @returns {string}
 */
function read(fileName) {
    return fs.readFileSync(fileName, 'utf-8');
}

/**
 * Метод используется для записи в файл.
 * @param fileName
 * @param fileContent
 * @param mode
 */
function write(fileName, fileContent, mode = 'w') {
    if (mode === 'w') {
        fs.writeFileSync(fileName, fileContent);
    } else {
        fs.appendFileSync(fileName, fileContent);
    }
}

/**
 * Разрешает запись только в обычный файл или по свободному пути.
 * @param {string} envPath Путь к .env
 * @returns {boolean} Файл уже существует
 */
function checkEnvTarget(envPath) {
    const stat = fs.lstatSync(envPath, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) {
        throw new Error(`Файл "${envPath}" является символической ссылкой — запись отклонена.`);
    }
    if (stat && !stat.isFile()) {
        throw new Error(`Путь "${envPath}" должен указывать на обычный файл.`);
    }
    return stat !== undefined;
}

/**
 * Создаёт временный каталог рядом с целью, исключённый из Git до записи содержимого.
 * @param {string} parent Родительский каталог
 * @param {string} prefix Префикс имени каталога
 * @returns {string} Путь временного каталога
 */
function createStagingDirectory(parent, prefix) {
    const dir = fs.mkdtempSync(path.join(parent, prefix));
    try {
        fs.writeFileSync(path.join(dir, '.gitignore'), '*\n', { flag: 'wx' });
        return dir;
    } catch (error) {
        removeStagingDirectory(dir, []);
        throw error;
    }
}

/**
 * Удаляет служебные файлы и пустой каталог. Правило Git удаляется последним.
 * @param {string} dir Временный каталог
 * @param {string[]} files Имена созданных файлов внутри каталога
 */
function removeStagingDirectory(dir, files) {
    try {
        for (const file of files) {
            fs.rmSync(path.join(dir, file), { force: true });
        }
        fs.rmSync(path.join(dir, '.gitignore'), { force: true });
        fs.rmdirSync(dir);
    } catch (error) {
        console.warn(`Не удалось убрать временный каталог "${dir}": ${error.message}`);
    }
}

/**
 * Записывает содержимое .env через дескриптор с правами 0600.
 * @param {string} envPath Путь файла
 * @param {string} content Содержимое
 * @param {string | number} flags Режим открытия файла
 */
function writeEnvFile(envPath, content, flags) {
    const fd = fs.openSync(envPath, flags, 0o600);
    try {
        if (process.platform !== 'win32') {
            fs.fchmodSync(fd, 0o600);
        }
        fs.writeFileSync(fd, content, { encoding: 'utf8', flush: true });
    } finally {
        fs.closeSync(fd);
    }
}

/**
 * Готовит замену .env в том же каталоге, чтобы rename был атомарным.
 * Временный файл закрыт для других пользователей POSIX и исключён из Git.
 * @param {string} envPath Путь к .env
 * @param {(previous: string | null) => string} update Новое содержимое из снимка файла
 * @returns {{commit: () => void, dispose: () => void}} Замена исходника и очистка временного каталога
 */
function prepareEnvUpdate(envPath, update) {
    const target = path.resolve(envPath);
    const snapshot = () => (checkEnvTarget(target) ? fs.readFileSync(target, 'utf8') : null);
    const previous = snapshot();
    if (previous !== null) {
        fs.accessSync(target, fs.constants.W_OK);
    }
    const content = update(previous);
    const dir = createStagingDirectory(path.dirname(target), '.umbot-env-');
    const staged = path.join(dir, '.env');
    const dispose = () => removeStagingDirectory(dir, ['.env']);

    try {
        writeEnvFile(staged, content, 'wx');
    } catch (error) {
        dispose();
        throw error;
    }

    return {
        commit() {
            if (snapshot() !== previous) {
                throw new Error(`Файл "${envPath}" изменился. Повторите команду.`);
            }
            fs.renameSync(staged, target);
        },
        dispose,
    };
}

/**
 * Пишет .env с секретами и правами 0600: файл с токенами не должен быть читаем
 * другими пользователями хоста. Уже существующему файлу права тоже ужесточаются —
 * он мог быть создан ранее с правами по умолчанию.
 * @param {string} envPath Путь к .env
 * @param {string} content Содержимое .env
 * @param {{append: boolean}} [options] append — дописать в конец вместо перезаписи
 * @returns {void}
 */
function writeEnvSecure(envPath, content, options = {}) {
    if (!options.append) {
        const prepared = prepareEnvUpdate(envPath, () => content);
        try {
            prepared.commit();
        } finally {
            prepared.dispose();
        }
        return;
    }
    checkEnvTarget(envPath);
    const { O_CREAT, O_WRONLY, O_APPEND, O_NOFOLLOW } = fs.constants;
    // O_NOFOLLOW закрывает гонку между lstat и open; на Windows флаг не поддержан.
    const noFollow = process.platform === 'win32' ? 0 : O_NOFOLLOW || 0;
    writeEnvFile(envPath, content, O_CREAT | O_WRONLY | noFollow | O_APPEND);
}

/**
 * Записывает переменные в `.env`, не затирая пользовательские значения.
 *
 * Отсутствующие переменные дописываются, пустые значения заполняются: файл
 * создаётся генератором с подсказками `ИМЯ=`, и значение из конфига должно
 * попасть в такой файл, а не остаться потерянным. Разбор снимка идёт через
 * `parseEnv` (учитывает `export`, кавычки, комментарии и многострочные значения),
 * а тот же снимок перед заменой проверяется на конкурентную правку.
 * @param {string} envPath Путь к .env
 * @param {Array<{envName: string, value: string}>} entries Переменные для записи
 * @returns {{created: boolean, added: string[], filled: string[]}} Что записано
 */
function mergeEnvFile(envPath, entries) {
    const result = { created: false, added: [], filled: [] };
    let changed = false;
    const prepared = prepareEnvUpdate(envPath, (previous) => {
        result.created = previous === null;
        result.added = [];
        result.filled = [];
        const parsed = previous === null ? {} : parseEnv(previous);
        const eol =
            previous !== null &&
            previous.includes(String.fromCharCode(13) + String.fromCharCode(10))
                ? String.fromCharCode(13) + String.fromCharCode(10)
                : String.fromCharCode(10);
        const content =
            previous === null
                ? [
                      '# Токены платформ и другие секреты бота. Файл не коммитится (.gitignore).',
                      '# Впишите значение после «=» без пробелов и кавычек: ИМЯ=значение',
                  ].join(eol) + eol
                : previous;
        const lines = content.split(/\r?\n/);
        if (lines.length > 0 && lines[lines.length - 1] === '') {
            lines.pop();
        }
        const lineByName = findEnvDeclarationLines(lines);
        // Одинаковые имена из разных источников (токен платформы и пустой
        // плейсхолдер) записываются один раз; непустое значение приоритетнее.
        const requested = new Map();
        for (const { envName, value } of entries) {
            const current = requested.get(envName);
            if (current === undefined || (current === '' && value !== '')) {
                requested.set(envName, value);
            }
        }
        for (const [envName, value] of requested) {
            // Некоторые версии Node оставляют export в имени пустой переменной.
            const parsedName = Object.hasOwn(parsed, envName) ? envName : 'export ' + envName;
            if (Object.hasOwn(parsed, parsedName)) {
                if (parsed[parsedName] !== '' || value === '') {
                    continue;
                }
                const index = lineByName.get(envName);
                if (index === undefined) {
                    lines.push(envName + '=' + value);
                } else {
                    lines[index] = replaceEnvLineValue(lines[index], envName, value);
                }
                result.filled.push(envName);
                changed = true;
                continue;
            }
            lines.push(envName + '=' + value);
            result.added.push(envName);
            changed = true;
        }
        return lines.join(eol) + eol;
    });
    try {
        if (result.created || changed) {
            prepared.commit();
        }
    } finally {
        prepared.dispose();
    }
    return result;
}

/**
 * Находит строки объявлений переменных верхнего уровня (вне многострочных
 * значений в кавычках). При повторе ключа побеждает последнее объявление —
 * так же читает `parseEnv`.
 * @param {string[]} lines Строки файла
 * @returns {Map<string, number>} Ключ → индекс строки
 */
function findEnvDeclarationLines(lines) {
    const result = new Map();
    let multilineQuote = null;
    for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        if (multilineQuote !== null) {
            if (closesEnvQuote(line, multilineQuote)) {
                multilineQuote = null;
            }
            continue;
        }
        let text = line.trimStart();
        if (text.startsWith('export') && text.length > 6 && /\s/.test(text[6])) {
            text = text.slice(6).trimStart();
        }
        const eq = text.indexOf('=');
        if (eq <= 0) {
            continue;
        }
        const name = text.slice(0, eq).trimEnd();
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
            continue;
        }
        result.set(name, i);
        multilineQuote = openEnvQuote(text.slice(eq + 1));
    }
    return result;
}

/**
 * Открытая многострочная кавычка в значении строки (если есть).
 * @param {string} value Часть строки после «=»
 * @returns {string|null} Символ кавычки или null
 */
function openEnvQuote(value) {
    const trimmed = value.trimStart();
    const quote = trimmed[0];
    if (quote !== '"' && quote !== "'") {
        return null;
    }
    return countUnescaped(trimmed, quote) % 2 === 1 ? quote : null;
}

/**
 * Закрывается ли многострочная кавычка на этой строке.
 * @param {string} line Строка
 * @param {string} quote Символ кавычки
 * @returns {boolean} true, если кавычка закрыта
 */
function closesEnvQuote(line, quote) {
    return countUnescaped(line, quote) % 2 === 1;
}

/**
 * Считает неэкранированные вхождения символа.
 * @param {string} text Текст
 * @param {string} char Символ
 * @returns {number} Количество
 */
function countUnescaped(text, char) {
    let count = 0;
    let escaped = false;
    for (const current of text) {
        if (escaped) {
            escaped = false;
            continue;
        }
        if (current === '\\') {
            escaped = true;
            continue;
        }
        if (current === char) {
            count += 1;
        }
    }
    return count;
}

/**
 * Заменяет значение существующей строки объявления, сохраняя `export` и
 * комментарий после пустого значения.
 * @param {string} line Строка объявления
 * @param {string} name Имя переменной
 * @param {string} value Новое значение
 * @returns {string} Обновлённая строка
 */
function replaceEnvLineValue(line, name, value) {
    const eq = line.indexOf('=');
    if (eq < 0) {
        return name + '=' + value;
    }
    const prefix = line.slice(0, eq + 1);
    const comment = line.slice(eq + 1).trimStart();
    if (comment.startsWith('#')) {
        return prefix + value + ' ' + comment;
    }
    return prefix + value;
}

/** Управляющие символы в ответе платформы: ESC/CR/NL подделывают строки отчёта. */
// eslint-disable-next-line no-control-regex -- управляющие символы вычищаются намеренно
const TERMINAL_UNSAFE = /[\u0000-\u001f\u007f-\u009f]/g;
const MAX_REPORT_TEXT = 500;
/** Секреты в query-параметрах URL (webhook может содержать токен в адресе). */
const SECRET_QUERY_PARAM = /([?&](?:token|key|secret|access_token|api_key)=)[^&\s]+/gi;

/**
 * Делает текст из ответа платформы безопасным для терминала: экранирует
 * управляющие символы, маскирует секреты в query и ограничивает длину.
 * @param {unknown} value Текст строки отчёта
 * @returns {string} Однострочный безопасный текст
 */
function sanitizeCliText(value) {
    return String(value)
        .replace(
            TERMINAL_UNSAFE,
            (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
        )
        .replace(SECRET_QUERY_PARAM, '$1***')
        .slice(0, MAX_REPORT_TEXT);
}

/**
 * Загружает парсер значения .env из сборки, а в исходниках без сборки — из JS-модуля.
 * Один парсер с рантаймом и генератором: второй экземпляр в CLI разошёлся бы с фреймворком.
 * @returns {(raw: string) => string | undefined} Функция разбора значения .env
 */
function loadParseEnvValue() {
    const candidates = [
        path.join(__dirname, '..', 'dist', 'utils', 'envValue.js'),
        path.join(__dirname, '..', 'src', 'utils', 'envValue.js'),
    ];
    for (const candidate of candidates) {
        try {
            const loaded = require(candidate);
            if (typeof loaded.parseEnvValue === 'function') {
                return loaded.parseEnvValue;
            }
        } catch (error) {
            if (error && error.code !== 'MODULE_NOT_FOUND') {
                throw error;
            }
        }
    }
    throw new Error(
        'Не найден парсер .env (dist/utils/envValue.js). Выполните npm run build в корне пакета umbot.',
    );
}

/**
 * Методы для работы с файлами.
 */
exports.utils = {
    createStagingDirectory,
    prepareEnvUpdate,
    removeStagingDirectory,
    loadParseEnvValue,
    sanitizeCliText,
    /**
     * Метод используется для проверки существования файла.
     * @param file
     * @returns {boolean}
     */
    isFile,
    /**
     * Метод используется для проверки существования папки.
     * @param file
     * @returns {boolean}
     */
    isDir,
    /**
     * Проверяет, что путь является символической ссылкой/junction.
     * @param file Путь
     * @returns {boolean}
     */
    isSymlink,
    /**
     * Проверяет, что запись не выйдет за пределы корня проекта.
     * @param {string} root Корень проекта
     * @param {string} target Проверяемый путь
     * @returns {void}
     */
    assertSafeTarget,
    /**
     * Создаёт папку внутри корня проекта с защитой от ссылок.
     * @param {string} root Корень проекта
     * @param {string} dir Создаваемая папка
     * @returns {void}
     */
    ensureDir,
    /**
     * Записывает файл внутри корня проекта с защитой от ссылок.
     * @param {string} root Корень проекта
     * @param {string} file Путь файла
     * @param {string} content Содержимое
     * @returns {void}
     */
    writeProjectFile,
    /**
     * Метод используется для чтения содержимого файла.
     * @param fileName
     * @returns {string}
     */
    read,
    /**
     * Метод используется для записи в файл.
     * @param fileName
     * @param fileContent
     * @param mode
     */
    write,
    /**
     * Пишет .env с правами 0600 (см. описание функции writeEnvSecure).
     * @param {string} envPath Путь к .env
     * @param {string} content Содержимое .env
     * @param {{append: boolean}} [options] append — дописать в конец вместо перезаписи
     * @returns {void}
     */
    writeEnvSecure,
    /**
     * Дописывает переменные в .env, заполняя пустые значения.
     * @param {string} envPath Путь к .env
     * @param {Array<{envName: string, value: string}>} entries Переменные
     * @returns {{created: boolean, added: string[], filled: string[]}}
     */
    mergeEnvFile,
    /** Готовит значение для строки .env (кавычки при пробелах/«#»/внешних кавычках). */
    formatEnvValue,
    /** Строит валидный slug имени проекта (пакет, образ, функция). */
    slugify,
    /**
     * Проверяет, что env-файл указан в .gitignore проекта.
     * @param {string} envPath Путь к env-файлу
     * @param {string} [cwd] Каталог проекта
     * @returns {boolean}
     */
    isEnvIgnored,
};
