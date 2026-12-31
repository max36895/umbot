/**
 * Примеры из README и getting-started: TS-блоки компилируются против текущего dist,
 * а `npx umbot create ... --minimal` собирается тем же способом, что и проект пользователя.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { extractFencedBlocks } from '../../scripts/verify-docs.js';
import { expectProjectToTypeCheck } from '../helpers/typecheck';
import { createTestDir, removeTestDir } from '../helpers/tmpDir';

const PROJECT_ROOT = resolve(__dirname, '..', '..');
const CLI_PATH = join(PROJECT_ROOT, 'cli', 'umbot.js');

/**
 * Блок самодостаточен для проверки типов: импортирует только umbot и его точки входа.
 * @param block Блок кода из Markdown
 * @returns true, если блок можно компилировать отдельным файлом
 */
function isUmbotSnippet(block: { lang: string; body: string }): boolean {
    if (block.lang !== 'ts') {
        return false;
    }
    const imports = [...block.body.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((match) => match[1]);
    return (
        imports.length > 0 &&
        imports.every((name) => name === 'umbot' || (name?.startsWith('umbot/') ?? false))
    );
}

/**
 * Создаёт минимальный TS-проект из набора сниппетов.
 * @param dir Папка проекта
 * @param snippets Тексты ts-блоков
 */
function writeSnippetProject(dir: string, snippets: string[]): void {
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({ name: 'docs-snippets', private: true, version: '1.0.0' }),
    );
    writeFileSync(
        join(dir, 'tsconfig.json'),
        JSON.stringify(
            {
                compilerOptions: {
                    module: 'Node16',
                    moduleResolution: 'Node16',
                    target: 'ES2023',
                    strict: true,
                    skipLibCheck: true,
                    esModuleInterop: true,
                    allowSyntheticDefaultImports: true,
                    types: ['node'],
                },
                include: ['src/**/*.ts'],
            },
            null,
            4,
        ),
    );
    snippets.forEach((body, index) => {
        writeFileSync(join(dir, 'src', `snippet-${index}.ts`), body, 'utf8');
    });
}

describe('примеры из документации', () => {
    it('TS-блоки README и getting-started компилируются против текущего API', async () => {
        const docs = ['README.md', 'src/docs/getting-started.md'];
        const snippets = docs.flatMap((file) =>
            extractFencedBlocks(readFileSync(join(PROJECT_ROOT, file), 'utf8')).filter(
                isUmbotSnippet,
            ),
        );
        // Echo-бот из README и примеры Alisa/Telegram из getting-started.
        expect(snippets.length).toBeGreaterThanOrEqual(3);

        const dir = createTestDir('docs-snippets');
        try {
            writeSnippetProject(
                dir,
                snippets.map((snippet) => snippet.body),
            );
            expectProjectToTypeCheck(dir);
        } finally {
            await removeTestDir(dir);
        }
    });

    it('npx umbot create --minimal создаёт проект без контроллера, который компилируется', async () => {
        const dir = createTestDir('docs-cli-minimal');
        try {
            execFileSync(process.execPath, [CLI_PATH, 'create', 'demo_min', '--minimal'], {
                cwd: dir,
                encoding: 'utf8',
                stdio: 'pipe',
            });
            const projectDir = join(dir, 'demo_min');
            expect(existsSync(join(projectDir, 'src', 'index.ts'))).toBe(true);
            expect(existsSync(join(projectDir, 'src', 'controller'))).toBe(false);
            expectProjectToTypeCheck(projectDir);
        } finally {
            await removeTestDir(dir);
        }
    });
});
