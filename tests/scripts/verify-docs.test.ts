/**
 * scripts/verify-docs.js: проверки версий, синхронности README и негативные фикстуры.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
    ENGINE_MENTION_FILES,
    NODE_REQUIREMENT_FILES,
    compareNodeVersions,
    collectErrors,
    extractFencedBlocks,
    extractGuideVersions,
    extractNodeMentions,
} from '../../scripts/verify-docs.js';
import { createTestDir, removeTestDir } from '../helpers/tmpDir';

const PROJECT_ROOT = resolve(__dirname, '..', '..');
const SCRIPT = join(PROJECT_ROOT, 'scripts', 'verify-docs.js');

/**
 * Пишет файл во временный корень, создавая родительские папки.
 * @param root Корень фикстуры
 * @param relative Путь относительно корня
 * @param content Содержимое
 */
function writeFixtureFile(root: string, relative: string, content: string): void {
    const full = join(root, relative);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
}

/**
 * Создаёт минимальный согласованный набор файлов; переопределения позволяют внести поломку.
 * @param overrides Файлы, которые заменяют согласованные версии
 * @returns Корень фикстуры
 */
function createDocsFixture(overrides: Record<string, string> = {}): string {
    const root = createTestDir('verify-docs');
    writeFixtureFile(
        root,
        'package.json',
        JSON.stringify({ name: 'fixture', version: '3.2.0', engines: { node: '>=20.20.2' } }),
    );
    writeFixtureFile(
        root,
        'cli/template/package.json.text',
        JSON.stringify({ engines: { node: '>=24.0.0' } }),
    );
    const readme = [
        '# umbot',
        '',
        'Node.js 20.20.2 or later; generated projects need Node.js 24.',
        'Guide: https://www.maxim-m.ru/docs/umbot/v-3.2/guides/GUIDE',
        '',
        '```bash',
        'node -e "console.log(\'Hello from umbot!\')"',
        '```',
    ].join('\n');
    writeFixtureFile(root, 'README.md', readme);
    writeFixtureFile(root, 'README.ru.md', readme);
    for (const file of new Set([...ENGINE_MENTION_FILES, ...NODE_REQUIREMENT_FILES])) {
        if (file === 'README.md' || file === 'README.ru.md') {
            continue;
        }
        writeFixtureFile(root, file, 'Node.js 20.20.2');
    }
    for (const file of [
        'live-test/README.md',
        'src/plugins/README.md',
        'src/middleware/README.md',
        'src/extPlugins/README.md',
        'src/components/README.md',
    ]) {
        writeFixtureFile(root, file, '# Модуль\n\nNode.js 20.20.2');
    }
    writeFixtureFile(root, 'i18n/en/config.json', JSON.stringify({ pages: [] }));
    for (const [file, content] of Object.entries(overrides)) {
        writeFixtureFile(root, file, content);
    }
    return root;
}

describe('scripts/verify-docs.js: разбор разметки', () => {
    it('извлекает fenced-блоки с языком и пустыми строками внутри', () => {
        const markdown =
            'Текст\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```\n\n```bash\nnpm start\n```\n';
        expect(extractFencedBlocks(markdown)).toEqual([
            { lang: 'ts', body: 'const a = 1;\n\nconst b = 2;\n' },
            { lang: 'bash', body: 'npm start\n' },
        ]);
    });

    it('сравнивает версии Node как числа, а не строки', () => {
        expect(compareNodeVersions('20.19.0', '20.20.2')).toBe(-1);
        expect(compareNodeVersions('20.20.2', '20.20.2')).toBe(0);
        expect(compareNodeVersions('24', '20.20.2')).toBe(1);
    });

    it('находит упоминания Node с номерами строк, включая русские формулировки', () => {
        expect(
            extractNodeMentions(
                'Node.js 20.20.2\nтекст\nNode 24 и Node без версии\n**Node.js** от 20.20.2\nNode.js ≥ 24',
            ),
        ).toEqual([
            { version: '20.20.2', line: 1 },
            { version: '24', line: 3 },
            { version: '20.20.2', line: 4 },
            { version: '24', line: 5 },
        ]);
    });

    it('находит версии в ссылках на гайды, включая английские', () => {
        expect(
            extractGuideVersions(
                'см. https://www.maxim-m.ru/docs/umbot/v-3.2/guides/GUIDE и ' +
                    'https://www.maxim-m.ru/docs/umbot/en/v-3.2/guides/FAQ',
            ),
        ).toEqual([
            { version: '3.2', line: 1 },
            { version: '3.2', line: 1 },
        ]);
    });
});

describe('scripts/verify-docs.js: проверки согласованности', () => {
    it('принимает согласованную фикстуру', async () => {
        const root = createDocsFixture();
        try {
            expect(collectErrors(root, { smoke: false })).toEqual([]);
        } finally {
            await removeTestDir(root);
        }
    });

    it('ловит требование Node ниже минимальной версии движка', async () => {
        const root = createDocsFixture({ 'examples/README.md': 'Node.js 20.19.0+' });
        try {
            expect(collectErrors(root, { smoke: false }).join('\n')).toContain(
                'examples/README.md:1: Node.js 20.19.0 ниже минимальной 20.20.2',
            );
        } finally {
            await removeTestDir(root);
        }
    });

    it('ловит пропавшее требование движка и CLI в README', async () => {
        const root = createDocsFixture({
            'examples/README.md': 'Нужен Node.js 24',
            'README.ru.md':
                '# umbot\n\n```bash\nnode -e "console.log(\'Hello from umbot!\')"\n```\n',
        });
        try {
            const errors = collectErrors(root, { smoke: false }).join('\n');
            expect(errors).toContain('examples/README.md: нет минимальной версии Node.js 20.20.2');
            expect(errors).toContain('README.ru.md: нет минимальной версии Node.js 20.20.2');
            expect(errors).toContain('README.ru.md: нет требования Node.js 24 для проекта из CLI');
        } finally {
            await removeTestDir(root);
        }
    });

    it('ловит расхождение блоков кода между README', async () => {
        const root = createDocsFixture({
            'README.ru.md': '# umbot\n\nNode.js 20.20.2; Node.js 24.\n\n```bash\nnpm start\n```\n',
        });
        try {
            expect(collectErrors(root, { smoke: false }).join('\n')).toContain('блок кода №1');
        } finally {
            await removeTestDir(root);
        }
    });

    it('ловит ссылку на гайд старой версии и хардкод версии в i18n-конфиге', async () => {
        const stale = 'https://www.maxim-m.ru/docs/umbot/v-3.1/guides/GUIDE';
        const readme = `# umbot\n\nNode.js 20.20.2; Node.js 24.\n${stale}\n\n\`\`\`bash\nnode -e "x"\n\`\`\`\n`;
        const root = createDocsFixture({
            'README.md': readme,
            'README.ru.md': readme,
            'i18n/en/config.json': JSON.stringify({
                siteUrl: 'https://www.maxim-m.ru/docs/umbot/en/v-3.2/guides/',
                pages: [],
            }),
        });
        try {
            const errors = collectErrors(root, { smoke: false }).join('\n');
            expect(errors).toContain('ссылка на гайд v-3.1, ожидается v-3.2');
            expect(errors).toContain('i18n/en/config.json: версия сайта захардкожена');
        } finally {
            await removeTestDir(root);
        }
    });

    it('ловит ссылку старой версии во вложенных README примеров', async () => {
        const root = createDocsFixture({
            'examples/skills/demo/README.md':
                'см. https://www.maxim-m.ru/docs/umbot/v-3.1/guides/GUIDE',
        });
        try {
            expect(collectErrors(root, { smoke: false }).join('\n')).toContain(
                'examples/skills/demo/README.md:1: ссылка на гайд v-3.1, ожидается v-3.2',
            );
        } finally {
            await removeTestDir(root);
        }
    });

    it('ловит отсутствие dist для smoke-примера', async () => {
        const root = createDocsFixture();
        try {
            expect(collectErrors(root, { smoke: true }).join('\n')).toContain('нет dist/');
        } finally {
            await removeTestDir(root);
        }
    });

    it('ловит неожиданный вывод smoke-примера', async () => {
        const readme =
            '# umbot\n\nNode.js 20.20.2; Node.js 24.\n\n```bash\n' +
            'node -e "console.log(\'wrong\')"\n```\n';
        const root = createDocsFixture({
            'README.md': readme,
            'README.ru.md': readme,
            'dist/test.js': '',
            'dist/plugins.js': '',
        });
        try {
            expect(collectErrors(root).join('\n')).toContain('неожиданный результат');
        } finally {
            await removeTestDir(root);
        }
    });

    it('скрипт на реальном репозитории завершается успешно и проверяет пример из README', () => {
        const output = execFileSync(process.execPath, [SCRIPT], {
            cwd: PROJECT_ROOT,
            encoding: 'utf8',
        });
        expect(output).toContain('Документация согласована');
    });
});
