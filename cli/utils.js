'use strict';
const fs = require('fs');
const path = require('path');

/**
 * Проверяет, что .env указан в .gitignore проекта.
 * @param {string} cwd Каталог проекта
 * @returns {boolean} true, если правило для .env найдено
 */
function isEnvIgnored(cwd) {
    const gitignore = path.join(cwd, '.gitignore');
    if (!fs.existsSync(gitignore)) {
        return false;
    }
    return fs
        .readFileSync(gitignore, 'utf8')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .some((line) => ['.env', '/.env', '.env*', '*.env', '.env.*'].includes(line));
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
 * Пишет .env с секретами и правами 0600: файл с токенами не должен быть читаем
 * другими пользователями хоста. Уже существующему файлу права тоже ужесточаются —
 * он мог быть создан ранее с правами по умолчанию.
 * @param {string} envPath Путь к .env
 * @param {string} content Содержимое .env
 * @param {{append: boolean}} [options] append — дописать в конец вместо перезаписи
 * @returns {void}
 */
function writeEnvSecure(envPath, content, options = {}) {
    const { O_CREAT, O_WRONLY, O_APPEND } = fs.constants;
    const fd = fs.openSync(envPath, O_CREAT | O_WRONLY | (options.append ? O_APPEND : 0), 0o600);
    try {
        if (process.platform !== 'win32') {
            fs.fchmodSync(fd, 0o600);
        }
        if (!options.append) {
            fs.ftruncateSync(fd);
        }
        fs.writeFileSync(fd, content, 'utf8');
    } finally {
        fs.closeSync(fd);
    }
}

/**
 * Методы для работы с файлами.
 */
exports.utils = {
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
