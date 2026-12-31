/**
 * Типечек сгенерированных/примерных проектов.
 *
 * Основной путь — программный API TypeScript в том же процессе Jest
 * (require('typescript') уже загружен ts-jest, поэтому компилятор не
 * поднимается заново на каждый проект: tsc CLI тратил ~1.5–2 с на запуск).
 * Если JS API недоступен (TypeScript 7 — нативный компилятор без API),
 * работает прежний путь через CLI tsc: контракт тот же.
 *
 * Рядом с проверяемым проектом пишется временный tsconfig
 * `tsconfig.umbot-typecheck.json`, расширяющий собственный tsconfig проекта
 * (наследуется вместе с outDir/rootDir/include — с noEmit они безвредны) и
 * подменяющий пакет `umbot` на собранные декларации dist/ репозитория.
 * Конфиг подчищается после запуска. paths задаются абсолютными путями от
 * корня репозитория — baseUrl не нужен (опция deprecated в TS 6.0).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { errorDiagnostics, formatDiagnostics, loadTypeScriptApi, parseTsConfig } from './tsApi';

/** Корень репозитория umbot (tests/helpers/.. /..). */
const PROJECT_ROOT = resolve(__dirname, '..', '..');

/** Имя временного конфига — пишется прямо в папку проверяемого проекта. */
const TYPECHECK_CONFIG = 'tsconfig.umbot-typecheck.json';

/**
 * Проверяет, что TS-проект компилируется без ошибок, с подменой пакета umbot
 * на текущие декларации dist/ репозитория.
 *
 * Диагностика компилятора уходит в исключение целиком — в отчёте теста видны
 * файлы и коды ошибок, а не только факт падения.
 *
 * @param projectPath Абсолютный путь к папке проекта с собственным tsconfig.json
 * @throws Error с полным выводом tsc, если проект не компилируется
 * @example
 * ```ts
 * import { expectProjectToTypeCheck } from '../helpers/typecheck';
 *
 * generateFromFlow(jsonPath, outputPath);
 * expectProjectToTypeCheck(outputPath);
 * ```
 */
export function expectProjectToTypeCheck(projectPath: string): void {
    const projectTsconfig = join(projectPath, 'tsconfig.json');
    if (!existsSync(projectTsconfig)) {
        throw new Error(`В проекте нет tsconfig.json: ${projectTsconfig}`);
    }

    const configPath = join(projectPath, TYPECHECK_CONFIG);
    writeFileSync(
        configPath,
        JSON.stringify(
            {
                extends: './tsconfig.json',
                compilerOptions: {
                    noEmit: true,
                    // `types` намеренно НЕ переопределяем: проверяется ровно тот
                    // набор типов, который задаёт tsconfig проекта: с types: ['node']
                    // здесь тест не заметил бы, что генератор from-flow его забыл
                    // (TS 6.0: types по умолчанию пуст). typeRoots нужен только
                    // для поиска @types в репозитории: проверяемые проекты
                    // зависимостей не устанавливают.
                    typeRoots: [join(PROJECT_ROOT, 'node_modules', '@types')],
                    paths: {
                        umbot: [join(PROJECT_ROOT, 'dist', 'index.d.ts')],
                        // Файл точки входа — Preload.d.ts с заглавной: wildcard
                        // dist/* на Linux ищет dist/preload.d.ts и не находит.
                        'umbot/preload': [join(PROJECT_ROOT, 'dist', 'Preload.d.ts')],
                        'umbot/*': [join(PROJECT_ROOT, 'dist', '*')],
                    },
                },
            },
            null,
            4,
        ),
        'utf8',
    );

    try {
        const ts = loadTypeScriptApi();
        if (ts) {
            const parsed = parseTsConfig(ts, configPath, projectPath, (path) =>
                readFileSync(path, 'utf8'),
            );
            const configErrors = errorDiagnostics(ts, parsed.errors);
            if (configErrors.length > 0) {
                throw new Error(
                    `Ошибка конфигурации tsc (${projectPath}):\n${formatDiagnostics(ts, configErrors)}`,
                );
            }
            const program = ts.createProgram({
                rootNames: parsed.fileNames,
                options: parsed.options,
            });
            const diagnostics = errorDiagnostics(ts, ts.getPreEmitDiagnostics(program));
            if (diagnostics.length > 0) {
                throw new Error(
                    `Проект не компилируется (${projectPath}):\n${formatDiagnostics(ts, diagnostics)}`,
                );
            }
            return;
        }

        // tsc берём из node_modules репозитория, а не проверяемого проекта:
        // генерируемые проекты собственных зависимостей не устанавливают.
        const tscBin = join(PROJECT_ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
        let stdout: string;
        try {
            // Ошибки компиляции = ненулевой exit-код tsc; вывод собираем в
            // исключение, чтобы в отчёте теста были файлы и коды ошибок.
            stdout = execFileSync(process.execPath, [tscBin, '-p', configPath], {
                encoding: 'utf8',
                stdio: ['ignore', 'pipe', 'pipe'],
            });
        } catch (error) {
            const execError = error as { stdout?: string; stderr?: string; message?: string };
            const output = [execError.stdout, execError.stderr].filter(Boolean).join('\n');
            throw new Error(
                `Проект не компилируется (${projectPath}):\n${output || execError.message}`,
                {
                    cause: error,
                },
            );
        }

        // Успешный tsc молчит; непустой вывод без кода ошибки — повод насторожиться.
        if (stdout.trim() !== '') {
            throw new Error(`tsc вернул непустой вывод (${projectPath}):\n${stdout}`);
        }
    } finally {
        rmSync(configPath, { force: true });
    }
}
