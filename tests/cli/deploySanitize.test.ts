/**
 * Тесты санитизации значений .env в генерируемом scripts/deploy.js (useCloud).
 *
 * Значения .env попадают в аргументы spawnSync с shell:true (Windows): cmd.exe
 * склеивает команду без экранирования, поэтому спецсимволы (&, |, ^, %, ", CRLF)
 * из значения токена исполнялись бы оболочкой или дописывали бы переменные .env.
 *
 * Скрипт исполняется по-настоящему: yc подменяется заглушкой, которая пишет
 * полученные аргументы в файл. Правила генерата проверяются на реальных
 * значениях .env, а не на их копии в тесте.
 */
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { generateFromFlow } from '../../cli/flowGenerator';

// Своя директория вывода (не общая с flowGenerator.test.ts): jest запускает
// сьюты параллельно, и rmSync общей папки в beforeEach ронял соседний сьют.
const TEST_DIR = path.join(__dirname, '__test_output__deploySanitize__');
const JSON_DIR = path.join(TEST_DIR, 'json');

beforeEach(() => {
    if (fs.existsSync(TEST_DIR)) {
        fs.rmSync(TEST_DIR, { recursive: true });
    }
    fs.mkdirSync(JSON_DIR, { recursive: true });
});

afterEach(() => {
    if (fs.existsSync(TEST_DIR)) {
        fs.rmSync(TEST_DIR, { recursive: true });
    }
});

/** Генерирует cloud-проект и возвращает путь к нему. */
function generateProject(envValue: string): string {
    const jsonPath = path.join(JSON_DIR, 'sanitize.json');
    const outputPath = path.join(TEST_DIR, 'sanitize');
    fs.writeFileSync(
        jsonPath,
        JSON.stringify({
            name: 'sanitize-probe',
            nodes: [],
            edges: [],
            tokens: { telegram: envValue },
            database: { type: 'none' },
        }),
    );
    generateFromFlow(jsonPath, outputPath, { useCloud: true });
    return outputPath;
}

interface IDeployRun {
    status: number | null;
    stderr: string;
    args: string[];
    files: string[];
}

/** Запускает сгенерированный deploy.js с заглушкой yc и возвращает её аргументы. */
function runDeploy(projectDir: string, envLines: string[]): IDeployRun {
    fs.mkdirSync(path.join(projectDir, 'dist', 'cloud'), { recursive: true });
    fs.writeFileSync(path.join(projectDir, 'dist', 'index.js'), 'обычная сборка');
    fs.writeFileSync(path.join(projectDir, 'dist', 'cloud', 'index.js'), 'облачная сборка');
    fs.writeFileSync(path.join(projectDir, '.env'), envLines.join('\n'));

    const binDir = path.join(TEST_DIR, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const argsFile = path.join(TEST_DIR, 'yc-args.json');
    fs.writeFileSync(
        path.join(binDir, 'yc.js'),
        `const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const stage = args[args.indexOf('--source-path') + 1];
fs.writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify({
    args,
    files: fs.readdirSync(stage, { recursive: true }).map((file) => file.split(path.sep).join('/')),
}));`,
    );
    fs.writeFileSync(path.join(binDir, 'yc.cmd'), '@node "%~dp0yc.js" %*\r\n');
    fs.writeFileSync(path.join(binDir, 'yc'), '#!/bin/sh\nnode "$(dirname "$0")/yc.js" "$@"\n', {
        mode: 0o755,
    });

    const result = spawnSync(process.execPath, [path.join(projectDir, 'scripts', 'deploy.js')], {
        env: {
            ...process.env,
            PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
        },
        encoding: 'utf8',
    });
    const { args, files } = JSON.parse(fs.readFileSync(argsFile, 'utf8')) as {
        args: string[];
        files: string[];
    };
    return {
        status: result.status,
        stderr: String(result.stderr ?? ''),
        args,
        files,
    };
}

describe('deploy.js: санитизация значений .env для spawnSync shell:true', () => {
    it('генерат содержит определения правил и вызовы', () => {
        const deployScript = fs.readFileSync(
            path.join(generateProject('plain-token'), 'scripts', 'deploy.js'),
            'utf8',
        );
        expect(deployScript).toContain('const sanitizeEnvValue = (value) =>');
        expect(deployScript).toContain("const useShell = process.platform === 'win32'");
        expect(deployScript).toContain("spawnSync(['yc', ...args.map(quoteArg)].join(' ')");
        // Цепочка replace собрана из escape-последовательностей, а не из
        // литеральных CR/LF внутри регулярок (иначе deploy.js падал с SyntaxError).
        expect(deployScript).toContain(String.raw`.replace(/[\r\n\0]/g, '')`);
        expect(deployScript).toContain(String.raw`.replace(/[\u0000-\u001f\u007f]/g, '')`);
        expect(deployScript).toContain(
            "return process.platform === 'win32' ? clean.replace(/\"/g, '').replace(/%/g, '') : clean;",
        );
        // export в .env разбирается так же, как loadEnvFile фреймворка.
        expect(deployScript).toContain(".map((line) => line.replace(/^export\\s+/, ''))");
    });

    it('вырезает кавычки, % и управляющие символы в реальном запуске deploy.js', () => {
        const projectDir = generateProject('placeholder');
        const isWindows = process.platform === 'win32';
        const { status, stderr, args } = runDeploy(projectDir, [
            'TELEGRAM_TOKEN=abc"def%PATH%&pipe|caret^',
            'VK_TOKEN=has\x01ctrl',
            'DB_PASSWORD=pass"word%100',
        ]);

        expect(status).toBe(0);
        expect(stderr).toContain('[deploy] VK_TOKEN: вырезаны символы');
        if (isWindows) {
            expect(stderr).toContain('[deploy] TELEGRAM_TOKEN: вырезаны символы');
            expect(stderr).toContain('[deploy] DB_PASSWORD: вырезаны символы');
        }

        const environment = args[args.indexOf('--environment') + 1]!;
        const pairs = environment.split(',');
        // & | ^ внутри двойных кавычек аргумента литеральны для cmd и сохраняются.
        expect(pairs).toContain(
            isWindows
                ? 'TELEGRAM_TOKEN=abcdefPATH&pipe|caret^'
                : 'TELEGRAM_TOKEN=abc"def%PATH%&pipe|caret^',
        );
        expect(pairs).toContain('VK_TOKEN=hasctrl');
        expect(pairs).toContain(
            isWindows ? 'DB_PASSWORD=password100' : 'DB_PASSWORD=pass"word%100',
        );
        if (isWindows) {
            expect(environment).not.toContain('"');
            expect(environment).not.toContain('%PATH%');
        }
        expect(environment).not.toContain('\x01');
    });
});

describe('deploy.js: разбор .env как у фреймворка', () => {
    // Регресс: deploy.js не отрезал инлайн-комментарий « #» и не снимал кавычки,
    // в отличие от loadEnvFile фреймворка: TELEGRAM_TOKEN=abc # prod локально
    // давал abc, а в облако уходил как «abc # prod».
    it('передаёт в --environment значения без комментариев и кавычек', () => {
        const projectDir = generateProject('placeholder');
        const { status, stderr, args, files } = runDeploy(projectDir, [
            'TELEGRAM_TOKEN="abc" # prod "label"',
            "VK_TOKEN='quoted value' # env 'label'",
            'DB_PASSWORD=pass#word',
            'EMPTY_VALUE=',
            'THIRD_PARTY_KEY=leak',
        ]);

        expect(status).toBe(0);
        expect(stderr).toContain('THIRD_PARTY_KEY');
        expect(stderr).toContain('не входит в список функции');
        expect(args[args.indexOf('--entrypoint') + 1]).toBe('dist/cloud/index.handler');
        expect(files.sort()).toEqual(['dist', 'dist/cloud', 'dist/cloud/index.js', 'package.json']);
        expect(fs.existsSync(args[args.indexOf('--source-path') + 1]!)).toBe(false);

        const environment = args[args.indexOf('--environment') + 1]!;
        const pairs = environment.split(',');
        expect(pairs).toContain('TELEGRAM_TOKEN=abc');
        expect(pairs).toContain('VK_TOKEN=quoted value');
        // Решётка без пробела перед ней — часть значения (как в loadEnvFile)
        expect(pairs).toContain('DB_PASSWORD=pass#word');
        expect(pairs.some((pair) => pair.startsWith('EMPTY_VALUE'))).toBe(false);
        // Сторонний секрет не нужен функции: в версию не передаётся.
        expect(pairs.some((pair) => pair.startsWith('THIRD_PARTY_KEY'))).toBe(false);
    });

    it('serverless.yml перечисляет allowlist, но не значения', () => {
        const projectDir = generateProject('plain-token');
        const yml = fs.readFileSync(path.join(projectDir, 'serverless.yml'), 'utf8');

        expect(yml).toContain('TELEGRAM_TOKEN: "${env:TELEGRAM_TOKEN}"');
        expect(yml).toContain('DB_PASSWORD: "${env:DB_PASSWORD}"');
        expect(yml).toContain('SPEECH_KIT_TOKEN: "${env:SPEECH_KIT_TOKEN}"');
        expect(yml).not.toContain('plain-token');
    });
});
