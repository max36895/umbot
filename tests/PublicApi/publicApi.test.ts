import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { expectProjectToTypeCheck } from '../helpers/typecheck';

/** Извлекает символы декларации, включая отсутствующие в runtime типы. */
function collectDeclarationExports(declaration: string): string[] {
    const names: string[] = [];
    for (const line of declaration.split('\n')) {
        if (!line.startsWith('export ')) {
            continue;
        }
        expect(line).not.toContain('export *');
        expect(line).not.toContain('export type *');
        const open = line.indexOf('{');
        if (line.startsWith('export {') || line.startsWith('export type {')) {
            for (const item of line.slice(open + 1, line.indexOf('}')).split(',')) {
                const name = item
                    .trim()
                    .replace(/^type /, '')
                    .split(' as ')
                    .pop();
                if (name) {
                    names.push(name);
                }
            }
        } else {
            const words = line
                .split(/\s+/)
                .filter((word) => !['export', 'declare', 'abstract'].includes(word));
            if (
                ['class', 'function', 'interface', 'type', 'enum', 'const', 'let'].includes(
                    words[0] ?? '',
                )
            ) {
                names.push(words[1]!.split(/[<(=:]/)[0]!);
            }
        }
    }

    return names;
}

it('conformance kit принимает типизированные встроенные адаптеры в strict TypeScript', () => {
    const directory = mkdtempSync(join(tmpdir(), 'umbot-conformance-types-'));
    try {
        writeFileSync(
            join(directory, 'tsconfig.json'),
            JSON.stringify({
                compilerOptions: {
                    module: 'Node16',
                    moduleResolution: 'Node16',
                    target: 'ES2023',
                    strict: true,
                    exactOptionalPropertyTypes: true,
                    skipLibCheck: true,
                    types: ['node'],
                    typeRoots: [resolve(__dirname, '../../node_modules/@types')],
                },
                include: ['index.ts'],
            }),
        );
        writeFileSync(
            join(directory, 'index.ts'),
            `
import { runAdapterConformance } from 'umbot/test';
import type { IAdapterConformanceSuite } from 'umbot/test';
import { TelegramAdapter, VkAdapter, MaxAdapter } from 'umbot/plugins';
const fixtures = { text: { body: '{}' } };
void runAdapterConformance({ adapter: new TelegramAdapter('test-token'), createAdapter: () => new TelegramAdapter('test-token'), fixtures });
void runAdapterConformance({ adapter: new VkAdapter('test-token'), fixtures });
void runAdapterConformance({ adapter: new MaxAdapter('test-token'), fixtures });
declare const legacy: IAdapterConformanceSuite;
void runAdapterConformance(legacy);
type TelegramQuery = Parameters<TelegramAdapter['setQueryData']>[0];
const typed: IAdapterConformanceSuite<TelegramQuery> = { adapter: new TelegramAdapter('test-token'), fixtures };
void runAdapterConformance(typed);
`,
        );
        expectProjectToTypeCheck(directory);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

/** Состав экспортов деклараций, включая типы, которые отсутствуют в runtime. */
it('фиксирует публичные символы каждой точки входа package.json', () => {
    const root = resolve(__dirname, '../..');
    const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as {
        exports: Record<string, { types: string }>;
    };
    const exports: Record<string, string[]> = {};
    for (const [entry, target] of Object.entries(pkg.exports)) {
        const declaration = readFileSync(resolve(root, target.types), 'utf8');
        const names = collectDeclarationExports(declaration);
        exports[entry] = [...new Set(names)].sort();
        expect(names.length).toBeGreaterThan(0);
    }
    expect(exports).toMatchSnapshot();
});
