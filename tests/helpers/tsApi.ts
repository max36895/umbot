/**
 * Доступ к программному API TypeScript для тестовых хелперов.
 *
 * В TypeScript 6 API (`createProgram`/`emit`) ещё есть и уже загружен ts-jest
 * в том же процессе Jest, поэтому компиляция проекта в тесте не поднимает
 * новый процесс tsc на каждый вызов. В TypeScript 7 (нативный компилятор)
 * JS API нет — `loadTypeScriptApi()` вернёт null, и хелперы откатываются на CLI.
 */
export interface ITsDiagnostic {
    category: number;
    code: number;
    messageText: unknown;
    file?: { fileName: string };
    start?: number;
}

export interface ITsParsedConfig {
    options: unknown;
    fileNames: string[];
    errors: ITsDiagnostic[];
}

export interface ITsEmitResult {
    emitSkipped: boolean;
    diagnostics: ITsDiagnostic[];
}

export interface ITsProgram {
    emit(): ITsEmitResult;
}

export interface ITsCompiler {
    DiagnosticCategory?: { Error: number };
    sys: unknown;
    readConfigFile(path: string, readFile: (path: string) => string | undefined): unknown;
    parseJsonConfigFileContent(
        config: unknown,
        host: unknown,
        basePath: string,
        existingOptions?: unknown,
        configFileName?: string,
    ): ITsParsedConfig;
    createProgram(options: { rootNames: string[]; options: unknown }): ITsProgram;
    getPreEmitDiagnostics(program: ITsProgram): ITsDiagnostic[];
    formatDiagnosticsWithColorAndContext(diagnostics: ITsDiagnostic[], host: unknown): string;
}

/**
 * Загружает программный API TypeScript, если установленная версия его публикует.
 * @returns API компилятора или null (TypeScript 7 без JS API / модуль не найден)
 */
export function loadTypeScriptApi(): ITsCompiler | null {
    try {
        const ts = require('typescript') as Partial<ITsCompiler>;
        if (
            typeof ts.readConfigFile === 'function' &&
            typeof ts.parseJsonConfigFileContent === 'function' &&
            typeof ts.createProgram === 'function' &&
            typeof ts.getPreEmitDiagnostics === 'function' &&
            typeof ts.formatDiagnosticsWithColorAndContext === 'function'
        ) {
            return ts as ITsCompiler;
        }
    } catch {
        // Модуль недоступен или не имеет JS API — остаётся CLI-путь.
    }
    return null;
}

/** Читает tsconfig и возвращает разобранные опции и список файлов (ошибки — исключением). */
export function parseTsConfig(
    ts: ITsCompiler,
    configPath: string,
    projectPath: string,
    readFile: (path: string) => string,
): ITsParsedConfig {
    const configFile = ts.readConfigFile(configPath, readFile) as {
        config?: unknown;
        error?: ITsDiagnostic;
    };
    if (configFile.error) {
        throw new Error(
            `Не удалось прочитать tsconfig (${projectPath}): ${JSON.stringify(configFile.error)}`,
        );
    }
    return ts.parseJsonConfigFileContent(
        configFile.config,
        ts.sys,
        // basePath — папка tsconfig: относительные extends/include решаются от неё.
        configPath.replace(/[\\/][^\\/]*$/, ''),
        undefined,
        configPath,
    );
}

/** Форматирует диагностики компилятора для текста ошибки теста. */
export function formatDiagnostics(ts: ITsCompiler, diagnostics: ITsDiagnostic[]): string {
    return ts.formatDiagnosticsWithColorAndContext(diagnostics, {
        getCanonicalFileName: (name: string): string => name,
        getCurrentDirectory: (): string => process.cwd(),
        getNewLine: (): string => '\n',
    });
}

/** Отбирает только ошибки компиляции (предупреждения не валят tsc). */
export function errorDiagnostics(ts: ITsCompiler, diagnostics: ITsDiagnostic[]): ITsDiagnostic[] {
    return diagnostics.filter(
        (diagnostic) => diagnostic.category === (ts.DiagnosticCategory?.Error ?? 1),
    );
}

/**
 * Компилирует проект через программный API и пишет JS в outDir из tsconfig.
 * @throws Error с диагностикой компилятора, если проект не собирается
 */
export function compileTsProject(
    ts: ITsCompiler,
    configPath: string,
    projectPath: string,
    readFile: (path: string) => string,
): void {
    const parsed = parseTsConfig(ts, configPath, projectPath, readFile);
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
    const emitResult = program.emit();
    const diagnostics = errorDiagnostics(ts, [
        ...ts.getPreEmitDiagnostics(program),
        ...emitResult.diagnostics,
    ]);
    if (diagnostics.length > 0 || emitResult.emitSkipped) {
        throw new Error(
            `Проект не компилируется (${projectPath}):\n${formatDiagnostics(ts, diagnostics)}`,
        );
    }
}
