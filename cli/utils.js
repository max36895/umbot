'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('node:child_process');

/** Шаблоны .gitignore, которые действительно покрывают корневой `.env`. */
const ENV_IGNORE_PATTERNS = ['.env', '/.env', '.env*', '*.env'];

/**
 * Проверяет, что .env указан в .gitignore проекта.
 *
 * Спрашивает git: в шаблонах gitignore сложные правила (`!`, `**`, вложенные
 * пути), и `.env.*` не покрывает `.env`. Без git или вне репозитория действует
 * консервативный разбор: сомнительный шаблон считается непокрытым, чтобы
 * предупреждение о секрете не пропало.
 * @param {string} cwd Каталог проекта
 * @returns {boolean} true, если `.env` игнорируется
 */
function isEnvIgnored(cwd) {
    // Только собственный репозиторий проекта: иначе git поднимется к родительскому
    // репозиторию, и чужой .gitignore определит судьбу секрета этого проекта.
    if (fs.existsSync(path.join(cwd, '.git'))) {
        const git = spawnSync('git', ['check-ignore', '--quiet', '--', '.env'], {
            cwd,
            stdio: 'ignore',
            windowsHide: true,
        });
        if (git.status === 0) {
            return true;
        }
        if (git.status === 1) {
            return false;
        }
    }
    return isEnvIgnoredByPattern(cwd);
}

/**
 * Разбор .gitignore без git: учитывает negated-правила в порядке объявления.
 * @param {string} cwd Каталог проекта
 * @returns {boolean} true, если корневой `.env` покрыт шаблоном
 */
function isEnvIgnoredByPattern(cwd) {
    const gitignore = path.join(cwd, '.gitignore');
    if (!fs.existsSync(gitignore)) {
        return false;
    }
    let ignored = false;
    for (const line of fs.readFileSync(gitignore, 'utf8').split(/\r?\n/)) {
        const pattern = line.trim();
        if (!pattern || pattern.startsWith('#')) {
            continue;
        }
        const negated = pattern.startsWith('!');
        const value = negated ? pattern.slice(1).trim() : pattern;
        if (ENV_IGNORE_PATTERNS.includes(value)) {
            ignored = !negated;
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
        return fs.lstatSync(file).isSymbolicLink();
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
 * Методы для работы с файлами.
 */
exports.utils = {
    createStagingDirectory,
    prepareEnvUpdate,
    removeStagingDirectory,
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
     * Проверяет, что .env указан в .gitignore проекта.
     * @param {string} cwd Каталог проекта
     * @returns {boolean}
     */
    isEnvIgnored,
};
