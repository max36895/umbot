/**
 * Проверки документации, которые ловят расхождения до релиза:
 *  - требования к Node в README, примерах и гайдах совпадают с package.json и CLI-шаблоном;
 *  - ссылки на гайды ведут на текущую версию сайта (major.minor из package.json);
 *  - README.md и README.ru.md содержат одинаковые блоки кода (не разъехались при правке одного);
 *  - пример локальной симуляции из README реально выполняется на собранном dist/.
 *
 * Типы TS-блоков README/getting-started и проект из `create --minimal` проверяет
 * tests/Docs/readmeExamples.test.ts; npm run docs:verify запускает и скрипт, и этот сьют.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');

/** README на двух языках: блоки кода в них обязаны совпадать. */
const README_FILES = ['README.md', 'README.ru.md'];

/** Файлы, где обязательно указано требование движка из engines.node. */
const ENGINE_MENTION_FILES = [...README_FILES, 'examples/README.md', 'src/docs/getting-started.md'];

/** Файлы, где обязательно указано требование к проекту из CLI. */
const CLI_MENTION_FILES = README_FILES;

/** Документы с требованиями к Node: любая версия в них не ниже engines.node. */
const NODE_REQUIREMENT_FILES = [
    ...README_FILES,
    'cli/README.md',
    'examples/README.md',
    'src/docs/FAQ.md',
    'src/docs/GUIDE.md',
    'src/docs/deployment.md',
    'src/docs/getting-started.md',
    'src/docs/platform-integration.md',
    'src/docs/adapter/dbAdapter.md',
    'src/docs/adapter/platformAdapter.md',
];

/**
 * Проверяет, что символ — цифра (без регулярного выражения).
 * @param {string | undefined} char Символ
 * @returns {boolean}
 */
function isDigitChar(char) {
    return char !== undefined && char >= '0' && char <= '9';
}

/**
 * Читает версию вида 20.20.2 с первой цифры от указанной позиции.
 * Без регулярного выражения: повторяющиеся группы в паттерне дают ложные
 * срабатывания security/detect-unsafe-regex.
 * @param {string} text Текст
 * @param {number} start Индекс, с которого начинается поиск
 * @returns {{ version: string, end: number } | null} Версия и индекс её конца
 */
function readVersionAt(text, start) {
    let index = start;
    while (index < text.length && !isDigitChar(text[index])) {
        index++;
    }
    if (index >= text.length) {
        return null;
    }
    const begin = index;
    let dots = 0;
    while (index < text.length) {
        if (isDigitChar(text[index])) {
            index++;
        } else if (text[index] === '.' && dots < 2 && isDigitChar(text[index + 1])) {
            dots++;
            index++;
        } else {
            break;
        }
    }
    return { version: text.slice(begin, index), end: index };
}

/**
 * Минимальная версия из диапазона engines (например, «>=20.20.2» → «20.20.2»).
 * @param {string} range Диапазон из engines.node
 * @returns {string | null} Версия или null, если её нет
 */
function engineVersion(range) {
    const found = readVersionAt(String(range), 0);
    return found ? found.version : null;
}

/**
 * Сравнивает версии Node как числа (20.9 < 20.20.2).
 * @param {string} left Первая версия
 * @param {string} right Вторая версия
 * @returns {number} -1, 0 или 1
 */
function compareNodeVersions(left, right) {
    const a = left.split('.').map((part) => Number.parseInt(part, 10));
    const b = right.split('.').map((part) => Number.parseInt(part, 10));
    for (let i = 0; i < 3; i++) {
        const diff = (a[i] ?? 0) - (b[i] ?? 0);
        if (diff !== 0) {
            return diff < 0 ? -1 : 1;
        }
    }
    return 0;
}

/**
 * Вытаскивает fenced-блоки кода из Markdown.
 * @param {string} markdown Текст файла
 * @returns {{ lang: string, body: string }[]} Блоки в порядке появления
 */
function extractFencedBlocks(markdown) {
    const blocks = [];
    const re = /^```([^\n`]*)\n([\s\S]*?)^```[ \t]*$/gm;
    let match;
    const text = markdown.replace(/\r\n/g, '\n');
    while ((match = re.exec(text)) !== null) {
        blocks.push({ lang: match[1].trim(), body: match[2] });
    }
    return blocks;
}

/** Слова между «Node.js» и версией, которые не меняют смысл требования: «Node.js от 20.20.2». */
const VERSION_LEAD_WORDS = ['от', 'версии', 'version', 'v'];
/** Символы сравнения/разделители между «Node.js» и версией: «Node.js ≥ 20.20.2». */
const VERSION_LEAD_SYMBOLS = ['>', '=', '≥', '—', '–', '-'];

/**
 * Пропускает пробелы, символы сравнения и слова вроде «от» перед номером версии.
 * @param {string} text Текст
 * @param {number} start Индекс после «Node»/«Node.js»
 * @param {number} end Конец строки
 * @returns {number} Индекс первого символа, который не относится к вводному слову
 */
function skipVersionLead(text, start, end) {
    const isLetter = (char) => char !== undefined && /[A-Za-zА-Яа-яЁё]/.test(char);
    let index = start;
    while (index < end) {
        const char = text[index];
        if (char === ' ' || char === '\t' || VERSION_LEAD_SYMBOLS.includes(char)) {
            index++;
            continue;
        }
        const word = VERSION_LEAD_WORDS.find((candidate) => {
            const slice = text.slice(index, index + candidate.length).toLowerCase();
            return slice === candidate && !isLetter(text[index + candidate.length]);
        });
        if (word) {
            index += word.length;
            continue;
        }
        break;
    }
    return index;
}

/**
 * Упоминания версий Node в тексте («Node.js 20.20.2», «Node.js от 24», «Node 20»).
 * @param {string} text Текст
 * @returns {{ version: string, line: number }[]} Версии и номера строк
 */
function extractNodeMentions(text) {
    const mentions = [];
    // Разметка жирного и кода не должна мешать: «**Node.js** от 20.20.2» — то же требование.
    const plain = text.replace(/\*\*|`/g, ' ');
    const re = /Node(?:\.js)?\s+/g;
    let match;
    while ((match = re.exec(plain)) !== null) {
        const lineEndIndex = plain.indexOf('\n', match.index);
        const lineEnd = lineEndIndex === -1 ? plain.length : lineEndIndex;
        const versionStart = skipVersionLead(plain, match.index + match[0].length, lineEnd);
        const found = isDigitChar(plain[versionStart]) ? readVersionAt(plain, versionStart) : null;
        if (found) {
            const line = plain.slice(0, match.index).split('\n').length;
            mentions.push({ version: found.version, line });
        }
    }
    return mentions;
}

/**
 * Версии в ссылках сайта вида docs/umbot/v-3.2/... или docs/umbot/en/v-3.2/....
 * @param {string} text Текст
 * @returns {{ version: string, line: number }[]} Версии и номера строк
 */
function extractGuideVersions(text) {
    const versions = [];
    const re = /docs\/umbot\/(?:en\/)?v-(\d+\.\d+)\//g;
    let match;
    while ((match = re.exec(text)) !== null) {
        const line = text.slice(0, match.index).split('\n').length;
        versions.push({ version: match[1], line });
    }
    return versions;
}

/**
 * Читает файл из корня проверки или фиксирует ошибку.
 * @param {string} root Корень
 * @param {string} file Относительный путь
 * @param {string[]} errors Список ошибок
 * @returns {string | null} Текст или null при отсутствии файла
 */
function tryRead(root, file, errors) {
    const full = path.join(root, file);
    if (!fs.existsSync(full)) {
        errors.push(`${file}: файл не найден`);
        return null;
    }
    return fs.readFileSync(full, 'utf8');
}

/**
 * Все markdown-файлы, где ищутся ссылки на сайт: оба README, CLI, примеры и src/docs.
 * @param {string} root Корень
 * @returns {string[]} Пути относительно root
 */
function listGuideFiles(root) {
    const files = new Set([
        ...README_FILES,
        'cli/README.md',
        'examples/README.md',
        'live-test/README.md',
        'src/plugins/README.md',
        'src/middleware/README.md',
        'src/extPlugins/README.md',
        'src/components/README.md',
    ]);
    const walk = (dir) => {
        if (!fs.existsSync(dir)) {
            return;
        }
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                // Зависимости внутри примеров не документация: их .md не проверяем.
                if (entry.name !== 'node_modules') {
                    walk(full);
                }
            } else if (entry.name.endsWith('.md')) {
                files.add(path.relative(root, full).split(path.sep).join('/'));
            }
        }
    };
    walk(path.join(root, 'src', 'docs'));
    walk(path.join(root, 'examples'));
    return [...files];
}

/**
 * Находит первое расхождение блоков кода между README.
 * @param {{ lang: string, body: string }[]} en Блоки README.md
 * @param {{ lang: string, body: string }[]} ru Блоки README.ru.md
 * @returns {string | null} Описание расхождения или null
 */
function firstBlockMismatch(en, ru) {
    if (en.length !== ru.length) {
        return `README.md и README.ru.md: разное число блоков кода (${en.length} и ${ru.length})`;
    }
    for (let i = 0; i < en.length; i++) {
        if (en[i].lang !== ru[i].lang || en[i].body.trim() !== ru[i].body.trim()) {
            return `README.md и README.ru.md: блок кода №${i + 1} (${en[i].lang || 'без языка'}) расходится — правьте оба README одинаково`;
        }
    }
    return null;
}

/**
 * Достаёт JS из примера локальной симуляции в README (`node -e "..."`).
 * @param {string} markdown Текст README
 * @returns {string | null} Код или null, если блок не найден
 */
function extractReadmeSimulation(markdown) {
    const block = extractFencedBlocks(markdown).find(
        (item) => item.lang === 'bash' && item.body.includes('node -e "'),
    );
    if (!block) {
        return null;
    }
    const match = block.body.match(/node -e "([\s\S]*)"/);
    return match ? match[1] : null;
}

/**
 * Удаляет временную папку, снимая ссылку на пакет до рекурсивного удаления:
 * иначе рекурсивный rm мог бы пойти по ссылке в корень репозитория.
 * @param {string} tmp Временная папка
 * @param {string} link Ссылка node_modules/umbot
 */
function removeTempDir(tmp, link) {
    try {
        fs.unlinkSync(link);
    } catch {
        try {
            fs.rmdirSync(link);
        } catch {
            // ссылки уже нет
        }
    }
    const resolvedTmp = path.resolve(tmp);
    const resolvedRoot = path.resolve(os.tmpdir());
    if (resolvedTmp.startsWith(`${resolvedRoot}${path.sep}`)) {
        // maxRetries: на Windows только что созданные файлы не сразу отпускаются системой.
        fs.rmSync(resolvedTmp, {
            recursive: true,
            force: true,
            maxRetries: 10,
            retryDelay: 50,
        });
    }
}

/**
 * Запускает пример из README в отдельной папке, подменяя пакет umbot на текущий репозиторий.
 * @param {string} root Корень репозитория
 * @param {string} code JS-код примера
 * @returns {string | null} Текст ошибки или null при успехе
 */
function runReadmeSimulation(root, code) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'umbot-docs-verify-'));
    const link = path.join(tmp, 'node_modules', 'umbot');
    try {
        fs.mkdirSync(path.dirname(link), { recursive: true });
        fs.symlinkSync(root, link, process.platform === 'win32' ? 'junction' : 'dir');
        const output = execFileSync(process.execPath, ['-e', code], {
            cwd: tmp,
            encoding: 'utf8',
            timeout: 30000,
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        return output.includes('Hello from umbot!')
            ? null
            : `README.md: пример вывел неожиданный результат: ${JSON.stringify(output.trim())}`;
    } catch (error) {
        return `README.md: пример не выполнился: ${error.stderr || error.message}`;
    } finally {
        removeTempDir(tmp, link);
    }
}

/**
 * Собирает все расхождения документации.
 * @param {string} root Корень репозитория
 * @param {{ smoke?: boolean }} options Запускать ли пример из README (в фикстурах выключается)
 * @returns {string[]} Список ошибок; пустой — всё согласовано
 */
function collectErrors(root, options = {}) {
    const smoke = options.smoke !== false;
    const errors = [];
    const pkg = JSON.parse(tryRead(root, 'package.json', errors) ?? '{}');
    const majorMinor = String(pkg.version ?? '')
        .split('.')
        .slice(0, 2)
        .join('.');
    const engineMin = engineVersion(pkg.engines?.node ?? '');
    const cliPkg = JSON.parse(tryRead(root, 'cli/template/package.json.text', errors) ?? '{}');
    const cliMin = engineVersion(cliPkg.engines?.node ?? '');
    const cliMajor = cliMin ? cliMin.split('.')[0] : null;

    if (!engineMin) {
        errors.push('package.json: не задан engines.node');
    }
    if (!cliMajor) {
        errors.push('cli/template/package.json.text: не задан engines.node');
    }

    for (const file of ENGINE_MENTION_FILES) {
        const text = tryRead(root, file, errors);
        if (text !== null && engineMin && !text.includes(engineMin)) {
            errors.push(`${file}: нет минимальной версии Node.js ${engineMin} из engines.node`);
        }
    }
    for (const file of CLI_MENTION_FILES) {
        const text = tryRead(root, file, errors);
        if (text !== null && cliMajor && !new RegExp(`Node\\.js\\s+${cliMajor}\\b`).test(text)) {
            errors.push(`${file}: нет требования Node.js ${cliMajor} для проекта из CLI`);
        }
    }
    for (const file of NODE_REQUIREMENT_FILES) {
        const text = tryRead(root, file, errors);
        if (text === null || !engineMin) {
            continue;
        }
        for (const mention of extractNodeMentions(text)) {
            if (compareNodeVersions(mention.version, engineMin) < 0) {
                errors.push(
                    `${file}:${mention.line}: Node.js ${mention.version} ниже минимальной ${engineMin}`,
                );
            }
        }
    }

    for (const file of listGuideFiles(root)) {
        const text = tryRead(root, file, errors);
        if (text === null || !majorMinor) {
            continue;
        }
        for (const mention of extractGuideVersions(text)) {
            if (mention.version !== majorMinor) {
                errors.push(
                    `${file}:${mention.line}: ссылка на гайд v-${mention.version}, ожидается v-${majorMinor} (версия из package.json)`,
                );
            }
        }
    }

    const i18nConfig = tryRead(root, 'i18n/en/config.json', errors);
    if (i18nConfig !== null && /v-\d+\.\d+/.test(i18nConfig)) {
        errors.push(
            'i18n/en/config.json: версия сайта захардкожена; её подставляет scripts/i18n-docs.js из package.json',
        );
    }

    const readmes = README_FILES.map((file) => tryRead(root, file, errors));
    if (readmes.every((text) => text !== null)) {
        const mismatch = firstBlockMismatch(
            extractFencedBlocks(readmes[0]),
            extractFencedBlocks(readmes[1]),
        );
        if (mismatch) {
            errors.push(mismatch);
        }
        if (smoke) {
            const simulation = extractReadmeSimulation(readmes[0]);
            if (!simulation) {
                errors.push('README.md: не найден пример локальной симуляции (node -e "...")');
            } else if (
                !fs.existsSync(path.join(root, 'dist', 'test.js')) ||
                !fs.existsSync(path.join(root, 'dist', 'plugins.js'))
            ) {
                errors.push('README.md: пример не проверить — нет dist/, выполните npm run build');
            } else {
                const smokeError = runReadmeSimulation(root, simulation);
                if (smokeError) {
                    errors.push(smokeError);
                }
            }
        }
    }

    return errors;
}

/**
 * Точка входа: печатает ошибки и выставляет код возврата.
 */
function main() {
    const errors = collectErrors(ROOT);
    if (errors.length > 0) {
        console.error('Проверка документации не прошла:');
        for (const error of errors) {
            console.error(` - ${error}`);
        }
        process.exitCode = 1;
        return;
    }
    console.log(
        'Документация согласована: Node, версии ссылок, блоки README и пример из README выполняются.',
    );
}

if (require.main === module) {
    main();
}

module.exports = {
    README_FILES,
    ENGINE_MENTION_FILES,
    NODE_REQUIREMENT_FILES,
    collectErrors,
    extractFencedBlocks,
    compareNodeVersions,
    extractNodeMentions,
    extractGuideVersions,
};
